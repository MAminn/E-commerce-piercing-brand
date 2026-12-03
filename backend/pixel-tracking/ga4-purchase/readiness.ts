import { sql } from "drizzle-orm";
import type { DatabaseClient } from "#root/shared/database/drizzle/db";
import {
  readGa4PurchaseOwner,
  setEffectiveGa4PurchaseOwner,
  setGa4PurchaseStorageReady,
  ga4ServerModeBlockers,
  noteGa4ServerReadiness,
  GA4_CONSENT_MECHANISM_AVAILABLE,
  type Ga4PurchaseOwner,
} from "#root/shared/config/ga4-purchase-owner";

/**
 * Boot gate: `shadow` / `server` take effect only when migrations 0069 AND
 * 0075 are in place — both tables, the unique index that limits each order
 * to one purchase row, the ownership / claim columns and the trigger that
 * keeps a decided owner and a taken claim immutable. Otherwise the app keeps
 * running in `browser` mode (the browser keeps sending GA4 purchase) and
 * logs why.
 *
 * The same check runs in `browser` mode too (one query at boot): when it
 * passes, order.create keeps the per-order context and browser token, so an
 * order placed right before an activation still has a claimable browser path.
 */

/** 0075 columns the ownership / claim code reads or writes. */
const OUTBOX_0075_COLUMNS = [
  "purchase_owner",
  "owner_reason",
  "owner_decided_at",
  "confirmation_seen_at",
  "browser_claim_id",
  "browser_claimed_at",
  "browser_claim_kind",
  "browser_dispatched_at",
  "observed_claim_at",
  "observed_dispatched_at",
  "browser_claim_mode",
] as const;
const CONTEXT_0075_COLUMNS = [
  "client_id_source",
  "session_id_source",
  "browser_token_hash",
  "captured_mode",
  "decision_requests",
  "decision_client_outcome",
] as const;
export interface Ga4PurchaseReadiness {
  ready: boolean;
  missing: string[];
}

type Executor = Pick<DatabaseClient, "execute">;

export async function checkGa4PurchaseReadiness(db: Executor): Promise<Ga4PurchaseReadiness> {
  try {
    const result = await db.execute(sql`
      SELECT
        to_regclass('public.ga4_purchase_outbox') IS NOT NULL AS outbox,
        to_regclass('public.ga4_purchase_context') IS NOT NULL AS context,
        EXISTS (
          SELECT 1 FROM pg_indexes
          WHERE schemaname = 'public'
            AND tablename = 'ga4_purchase_outbox'
            AND indexname = 'ga4_purchase_outbox_order_id_idx'
            AND indexdef ILIKE 'CREATE UNIQUE INDEX%'
        ) AS unique_idx,
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'ga4_purchase_outbox'
            AND column_name IN (${sql.join(OUTBOX_0075_COLUMNS.map((c) => sql`${c}`), sql`, `)})) AS outbox_cols,
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'ga4_purchase_context'
            AND column_name IN (${sql.join(CONTEXT_0075_COLUMNS.map((c) => sql`${c}`), sql`, `)})) AS context_cols,
        EXISTS (
          SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE c.relname = 'ga4_purchase_outbox' AND t.tgname = 'ga4_purchase_outbox_owner_guard' AND NOT t.tgisinternal
        ) AS owner_guard
    `);
    const row = (result as unknown as { rows: Array<Record<string, boolean | number>> }).rows[0] ?? {};
    const missing: string[] = [];
    if (!row.outbox) missing.push("table ga4_purchase_outbox");
    if (!row.context) missing.push("table ga4_purchase_context");
    if (!row.unique_idx) missing.push("unique index ga4_purchase_outbox_order_id_idx");
    if (Number(row.outbox_cols ?? 0) !== OUTBOX_0075_COLUMNS.length) missing.push("0075 ownership columns on ga4_purchase_outbox");
    if (Number(row.context_cols ?? 0) !== CONTEXT_0075_COLUMNS.length) missing.push("0075 columns on ga4_purchase_context");
    if (!row.owner_guard) missing.push("trigger ga4_purchase_outbox_owner_guard");
    return { ready: missing.length === 0, missing };
  } catch {
    return { ready: false, missing: ["readiness query failed"] };
  }
}

// ─── Server activation guard (Gate 1 D2 + D4) ───────────────────────────────

/**
 * Online orders that can still become paid but have no browser token: their
 * owner is decided only when they are paid, and if that makes them
 * browser_fallback in server mode, no confirmation page could ever claim
 * them. No lookback: an unpaid, non-cancelled online order can be paid at
 * any time (payment.createSession only refuses `paid`), however old.
 */
export const PAYABLE_UNPAID_ONLINE_WITHOUT_TOKEN = sql`
  SELECT count(*)::int AS n
  FROM "order" o
  WHERE o.payment_method <> 'cod'
    AND o.payment_status NOT IN ('paid', 'refunded')
    AND o.status <> 'cancelled'
    AND NOT EXISTS (
      SELECT 1 FROM ga4_purchase_context c
      WHERE c.order_id = o.id AND c.browser_token_hash IS NOT NULL
    )`;

interface Ga4ConfigProbeRow {
  enabled: boolean;
  pixel_id: string | null;
  has_api_secret: boolean;
  consent_required: boolean;
  consent_category: string | null;
}

export const GA4_SERVER_CONFIG_PROBE = sql`
  SELECT enabled, pixel_id,
         (access_token IS NOT NULL AND btrim(access_token) <> '') AS has_api_secret,
         consent_required, consent_category
  FROM pixel_config WHERE platform = 'google_ga4' LIMIT 1`;

export interface ActivationGuard {
  /** Server mode may run only when this is empty. */
  blockers: string[];
  unpaidOnlineWithoutToken: number | null;
  /** The GA4 row as server mode needs it (N1) — never the secret itself. */
  ga4Config: {
    present: boolean;
    enabled: boolean | null;
    measurementIdValid: boolean | null;
    apiSecretPresent: boolean | null;
  } | null;
  consentRequired: boolean | null;
  consentCategory: string | null;
  consentMechanismAvailable: boolean;
  checkedAt: string;
}

let lastGuard: ActivationGuard | null = null;

/** The guard as evaluated at boot (diagnostics). */
export function lastActivationGuard(): ActivationGuard | null {
  return lastGuard;
}

export async function checkServerActivationGuard(db: Executor, now: Date = new Date()): Promise<ActivationGuard> {
  const blockers: string[] = [];
  let unpaid: number | null = null;
  let consentRequired: boolean | null = null;
  let consentCategory: string | null = null;
  try {
    const r = (await db.execute(PAYABLE_UNPAID_ONLINE_WITHOUT_TOKEN)) as unknown as { rows: Array<{ n: number }> };
    unpaid = Number(r.rows[0]?.n ?? 0);
    if (unpaid > 0) blockers.push(`unpaid_online_orders_without_token:${unpaid}`);
  } catch {
    blockers.push("unpaid_online_check_failed");
  }
  let ga4Config: ActivationGuard["ga4Config"] = null;
  try {
    // The secret is reduced to a boolean in SQL: it never reaches the app here.
    const r = (await db.execute(GA4_SERVER_CONFIG_PROBE)) as unknown as { rows: Ga4ConfigProbeRow[] };
    const row = r.rows[0];
    consentRequired = row ? row.consent_required === true : null;
    consentCategory = row?.consent_category ?? null;
    const input = row
      ? {
          enabled: row.enabled === true,
          measurementId: row.pixel_id ?? null,
          apiSecretPresent: row.has_api_secret === true,
          consentRequired: row.consent_required === true,
        }
      : null;
    const configBlockers = ga4ServerModeBlockers(input);
    blockers.push(...configBlockers);
    noteGa4ServerReadiness(configBlockers, now);
    ga4Config = row
      ? {
          present: true,
          enabled: row.enabled === true,
          measurementIdValid: !configBlockers.includes("ga4_measurement_id_invalid"),
          apiSecretPresent: row.has_api_secret === true,
        }
      : { present: false, enabled: null, measurementIdValid: null, apiSecretPresent: null };
  } catch {
    blockers.push("ga4_config_check_failed");
    noteGa4ServerReadiness(["ga4_config_check_failed"], now);
  }
  return {
    blockers,
    unpaidOnlineWithoutToken: unpaid,
    ga4Config,
    consentRequired,
    consentCategory,
    consentMechanismAvailable: GA4_CONSENT_MECHANISM_AVAILABLE,
    checkedAt: now.toISOString(),
  };
}

/**
 * Decide and publish the effective owner. Call once at boot, before listen.
 *
 * `server` additionally needs the activation guard to pass (no payable
 * online order without a token; consent not required, or a consent
 * mechanism exists). Otherwise the effective mode is `shadow` — the browser
 * keeps sending every purchase exactly as before — and the blockers are
 * logged and shown in diagnostics. Restart once they are cleared.
 */
export async function initGa4PurchaseOwner(
  db: Executor,
  env: Record<string, string | undefined> = process.env,
): Promise<{
  requested: Ga4PurchaseOwner;
  effective: Ga4PurchaseOwner;
  readiness: Ga4PurchaseReadiness | null;
  guard: ActivationGuard | null;
}> {
  const requested = readGa4PurchaseOwner(env);
  const readiness = await checkGa4PurchaseReadiness(db);
  setGa4PurchaseStorageReady(readiness.ready);
  lastGuard = null;
  if (readiness.ready) {
    // Startup record of the consent policy both delivery paths apply, and of
    // whether the GA4 row would let server mode deliver (N1). Flags only —
    // the API secret is reduced to a boolean in SQL and never logged.
    try {
      const r = (await db.execute(GA4_SERVER_CONFIG_PROBE)) as unknown as { rows: Ga4ConfigProbeRow[] };
      const row = r.rows[0];
      console.info(
        `[GA4 Purchase] consent policy: required=${row ? row.consent_required : "no GA4 row"}` +
          ` category=${row?.consent_category ?? "analytics(default)"} consent mechanism=${GA4_CONSENT_MECHANISM_AVAILABLE ? "available" : "none"}`,
      );
      const blockers = ga4ServerModeBlockers(
        row
          ? {
              enabled: row.enabled === true,
              measurementId: row.pixel_id ?? null,
              apiSecretPresent: row.has_api_secret === true,
              consentRequired: row.consent_required === true,
            }
          : null,
      );
      console.info(
        `[GA4 Purchase] server-mode readiness: ${blockers.length === 0 ? "ok" : blockers.join(", ")}` +
          ` (GA4 row ${row ? `enabled=${row.enabled} measurement_id=${blockers.includes("ga4_measurement_id_invalid") ? "invalid" : "valid"} api_secret=${row.has_api_secret ? "present" : "missing"}` : "missing"})`,
      );
    } catch {
      console.warn("[GA4 Purchase] consent policy / server-mode readiness: GA4 row could not be read");
    }
  }
  if (requested === "browser") {
    setEffectiveGa4PurchaseOwner("browser");
    return { requested, effective: "browser", readiness, guard: null };
  }
  if (!readiness.ready) {
    setEffectiveGa4PurchaseOwner("browser");
    console.error(
      `[GA4 Purchase] GA4_PURCHASE_OWNER=${requested} requested but not ready (${readiness.missing.join(", ")}) — running in browser mode`,
    );
    return { requested, effective: "browser", readiness, guard: null };
  }
  let effective: Ga4PurchaseOwner = requested;
  let guard: ActivationGuard | null = null;
  if (requested === "server") {
    guard = await checkServerActivationGuard(db);
    lastGuard = guard;
    if (guard.blockers.length > 0) {
      effective = "shadow";
      console.error(
        `[GA4 Purchase] GA4_PURCHASE_OWNER=server requested but the activation guard blocks it (${guard.blockers.join(", ")}) — running in shadow mode`,
      );
    }
  }
  setEffectiveGa4PurchaseOwner(effective);
  console.info(`[GA4 Purchase] owner=${effective}`);
  return { requested, effective, readiness, guard };
}
