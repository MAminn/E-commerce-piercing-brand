import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { ga4PurchaseContext, ga4PurchaseOutbox, order } from "#root/shared/database/drizzle/schema";
import type { DatabaseClient } from "#root/shared/database/drizzle/db";
import { purchaseModeNow, type Ga4PurchaseOwner } from "#root/shared/config/ga4-purchase-owner";
import { ga4ReadinessInput, loadGa4ServerConfigOrNull, type Ga4ServerConfig } from "./config";
import { browserTokenMatches } from "./browser-token";
import { purchaseConsentAllows, type PurchaseConsentPolicy } from "./ownership";

/**
 * The confirmation page's AUTHORITATIVE, per-order answer to "may this
 * browser send the GA4 purchase now?" — asked in every mode, never inferred
 * from the mode flag the page was rendered with.
 *
 * Order of operations in the browser (frontend/tracking/ga4-purchase-gate.ts):
 *   1. decide + (when needed) atomically CLAIM, here
 *   2. only after a granted claim: gtag('event', 'purchase', …)
 *   3. gtag's event_callback → acknowledgeBrowserDispatch
 *
 * The claim is taken BEFORE gtag is called and is never released or retried
 * automatically: duplicate prevention comes first. A page that dies between
 * 1 and 2 loses that purchase; it shows in diagnostics as
 * claimed-but-not-dispatched. Neither the claim nor the acknowledgement
 * proves that GA4 received anything — only transaction-id reconciliation
 * against GA4 does. GA4's own transaction_id de-duplication is a secondary
 * safeguard, never the mechanism.
 *
 * Results:
 *   send / enforced — this page holds the order's one claim (claimId)
 *   send / observe  — shadow mode: the browser sends exactly as before; the
 *                     page records what it did, fire-and-forget (observe)
 *   send / legacy   — an order no claimable row covers (placed in browser
 *                     mode, or a historical shadow-era row): sent as before,
 *                     de-duplicated only per browser, as before. The server
 *                     never sends these, so no server duplicate is possible.
 *   no send         — with a reason code; nothing about the order is shown
 */

export type BrowserDecisionMode = "enforced" | "observe" | "legacy" | "none";

export type BrowserDecisionReason =
  | "claimed"
  | "claim_retry"
  | "shadow_observe"
  | "legacy_unmanaged"
  | "legacy_historical"
  | "legacy_not_ready"
  | "unauthorized"
  | "not_eligible"
  | "consent_held"
  | "server_owned"
  | "server_sent"
  | "server_in_flight"
  | "server_ambiguous"
  | "historical_server_row"
  | "already_claimed"
  | "already_sent_in_shadow";

export interface BrowserDecision {
  send: boolean;
  mode: BrowserDecisionMode;
  reason: BrowserDecisionReason;
  /** Present only with mode `enforced`: the claim this page holds. */
  claimId?: string;
}

/**
 * fallback            — a browser_fallback row (any mode)
 * shadow_era          — a shadow row, claimed after activation
 * server_row_takeover — a server-owned row that provably never reached GA4,
 *                       taken over by a page answered by a browser / shadow
 *                       instance: a rollback, OR an old instance still
 *                       serving during a rolling deployment. browser_claim_mode
 *                       records which mode granted it; the row cannot tell
 *                       the two situations apart, so it claims neither.
 */
export type ClaimKind = "fallback" | "shadow_era" | "server_row_takeover";

export interface OrderStateInput {
  paymentMethod: string;
  paymentStatus: string;
  status: string;
}

export interface OutboxRowInput {
  mode: string;
  status: string;
  purchaseOwner: string | null;
  ownerReason: string | null;
  ambiguousAttempts: number;
  heldReason?: string | null;
  browserClaimId: string | null;
  browserDispatchedAt: Date | null;
  observedClaimAt: Date | null;
  observedDispatchedAt: Date | null;
}

export type DecisionPlan =
  | { action: "deny"; reason: BrowserDecisionReason }
  | { action: "legacy"; reason: "legacy_unmanaged" | "legacy_historical" }
  | { action: "observe" }
  | { action: "regrant" }
  | { action: "claim"; kind: ClaimKind };

/** A placed purchase: COD at creation, or an online order once paid; never cancelled. */
export function isPlacedPurchase(o: OrderStateInput): boolean {
  if (o.status === "cancelled") return false;
  if (o.paymentMethod === "cod") return o.paymentStatus === "not_required";
  return o.paymentStatus === "paid";
}

/**
 * The decision matrix (pure). `mode` is the CURRENT effective mode of the
 * server answering, not the mode the page was rendered in.
 */
export function planBrowserDecision(input: {
  mode: Ga4PurchaseOwner;
  order: OrderStateInput;
  row: OutboxRowInput | null;
  /** Consent snapshot of the order (NULL = no context row). */
  consent: { consentAnalytics: boolean | null; consentMarketing: boolean | null } | null;
  consentPolicy: PurchaseConsentPolicy;
  attemptId: string;
}): DecisionPlan {
  const { mode, row } = input;
  if (!isPlacedPurchase(input.order)) return { action: "deny", reason: "not_eligible" };

  // No outbox row: placed in browser mode (or its enqueue failed). The
  // server will never send it, so the browser may — as before. In server
  // mode the shared consent policy applies to the browser too.
  if (!row) {
    if (mode === "server" && !purchaseConsentAllows(input.consentPolicy, input.consent)) {
      return { action: "deny", reason: "consent_held" };
    }
    return { action: "legacy", reason: "legacy_unmanaged" };
  }

  // Historical row (written before 0075): never written to, never replayed.
  if (row.purchaseOwner === null) {
    if (row.mode === "shadow") {
      if (mode === "server" && !purchaseConsentAllows(input.consentPolicy, input.consent)) {
        return { action: "deny", reason: "consent_held" };
      }
      return { action: "legacy", reason: "legacy_historical" };
    }
    return { action: "deny", reason: "historical_server_row" };
  }

  // This page's own earlier claim (a retried request whose answer was lost):
  // gtag has not been called for it, so granting it again cannot duplicate.
  if (row.browserClaimId !== null) {
    if (row.browserClaimId === input.attemptId && row.browserDispatchedAt === null) return { action: "regrant" };
    return { action: "deny", reason: "already_claimed" };
  }

  // Shadow-era row: the browser owned every purchase then.
  if (row.mode === "shadow") {
    // Shadow / browser mode: exactly the existing browser behaviour, which
    // has never applied the GA4 row's consent setting (a prospective
    // consent_held owner is reported in diagnostics, not enforced — see
    // README "Consent" for why this is not tightened silently).
    if (mode === "shadow") return { action: "observe" };
    if (mode === "browser") return { action: "legacy", reason: "legacy_historical" };
    // server: activated after this order — the server never sends shadow
    // rows. Consent applies to the browser as to the server; then one
    // enforced claim, unless the page was already seen sending it.
    if (row.ownerReason === "consent_held") return { action: "deny", reason: "consent_held" };
    if (row.observedClaimAt !== null || row.observedDispatchedAt !== null) {
      return { action: "deny", reason: "already_sent_in_shadow" };
    }
    return { action: "claim", kind: "shadow_era" };
  }

  // Server-era row: decided under server mode with the consent policy;
  // a consent-held purchase is sent by nobody, in every later mode.
  if (row.ownerReason === "consent_held") return { action: "deny", reason: "consent_held" };
  if (row.purchaseOwner === "browser_fallback") {
    return row.status === "browser_fallback" ? { action: "claim", kind: "fallback" } : { action: "deny", reason: "already_claimed" };
  }

  // Owner = server.
  if (row.status === "sent") return { action: "deny", reason: "server_sent" };
  if (row.status === "sending") return { action: "deny", reason: "server_in_flight" };
  if (row.ambiguousAttempts > 0) return { action: "deny", reason: "server_ambiguous" };
  if (mode === "server") return { action: "deny", reason: "server_owned" };
  // Answered by a browser / shadow instance (rollback, or an old instance
  // during a rolling deployment): the worker may not be running. A server
  // row that provably never reached GA4 may be taken over — once,
  // atomically, so a still-running worker can no longer claim it.
  if (row.status === "pending" || row.status === "failed" || (row.status === "held" && row.heldReason !== "no_browser_token")) {
    return { action: "claim", kind: "server_row_takeover" };
  }
  return { action: "deny", reason: "already_claimed" };
}

// ─── Database operations ────────────────────────────────────────────────────

type Db = Pick<DatabaseClient, "select" | "update" | "execute">;

export interface DecisionDeps {
  mode: Ga4PurchaseOwner;
  storageReady: boolean;
  now?: () => Date;
  /** Fail closed: a failed read must resolve to null (→ shadow in server mode). */
  loadConfig?: (db: Db) => Promise<Ga4ServerConfig | null>;
}

const DENY = (reason: BrowserDecisionReason): BrowserDecision => ({ send: false, mode: "none", reason });

/** Records the confirmation page's first arrival on a post-0075 row (never on a historical one). */
async function markSeen(db: Db, orderId: string, at: Date): Promise<void> {
  await db
    .update(ga4PurchaseOutbox)
    .set({ confirmationSeenAt: sql`coalesce(${ga4PurchaseOutbox.confirmationSeenAt}, ${at.toISOString()}::timestamptz)` as never })
    .where(and(eq(ga4PurchaseOutbox.orderId, orderId), isNotNull(ga4PurchaseOutbox.purchaseOwner), isNull(ga4PurchaseOutbox.confirmationSeenAt)));
}

/**
 * Atomic claim: one UPDATE whose WHERE re-checks every condition under the
 * row lock, so concurrent tabs / requests / an old worker cannot both win.
 * Returns whether THIS call took the claim.
 */
async function takeClaim(
  db: Db,
  orderId: string,
  kind: ClaimKind,
  attemptId: string,
  at: Date,
  grantingMode: Ga4PurchaseOwner,
): Promise<boolean> {
  const iso = at.toISOString();
  const kindCondition =
    kind === "fallback"
      ? sql`mode = 'server' AND purchase_owner = 'browser_fallback' AND status = 'browser_fallback'`
      : kind === "shadow_era"
        ? sql`mode = 'shadow' AND observed_claim_at IS NULL AND observed_dispatched_at IS NULL`
        : sql`mode = 'server' AND purchase_owner = 'server' AND status IN ('pending', 'failed', 'held') AND ambiguous_attempts = 0`;
  const result = await db.execute(sql`
    UPDATE ga4_purchase_outbox
    SET browser_claim_id = ${attemptId}::uuid,
        browser_claimed_at = ${iso}::timestamptz,
        browser_claim_kind = ${kind},
        browser_claim_mode = ${grantingMode},
        status = CASE WHEN mode = 'server' THEN 'browser_claimed' ELSE status END,
        confirmation_seen_at = coalesce(confirmation_seen_at, ${iso}::timestamptz),
        updated_at = ${iso}::timestamptz
    WHERE order_id = ${orderId}::uuid
      AND browser_claim_id IS NULL
      AND purchase_owner IS NOT NULL
      AND owner_reason IS DISTINCT FROM 'consent_held'
      AND ${kindCondition}
    RETURNING id
  `);
  return (result as unknown as { rows: unknown[] }).rows.length === 1;
}

export async function requestBrowserPurchaseDecision(
  db: Db,
  input: { orderId: string; token: string; attemptId: string },
  deps: DecisionDeps,
): Promise<BrowserDecision> {
  const now = (deps.now ?? (() => new Date()))();
  // Without 0075 there is no token to check and no row to claim. Only
  // possible in browser mode (shadow / server require it): legacy behaviour.
  if (!deps.storageReady && deps.mode === "browser") {
    return { send: true, mode: "legacy", reason: "legacy_not_ready" };
  }

  const [found] = await db
    .select({
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      status: order.status,
      tokenHash: ga4PurchaseContext.browserTokenHash,
      consentAnalytics: ga4PurchaseContext.consentAnalytics,
      consentMarketing: ga4PurchaseContext.consentMarketing,
    })
    .from(order)
    .innerJoin(ga4PurchaseContext, eq(ga4PurchaseContext.orderId, order.id))
    .where(eq(order.id, input.orderId))
    .limit(1);
  // Unknown order and wrong token answer identically: no existence oracle.
  if (!found || !browserTokenMatches(input.token, found.tokenHash)) return DENY("unauthorized");

  const [row] = await db
    .select({
      mode: ga4PurchaseOutbox.mode,
      status: ga4PurchaseOutbox.status,
      purchaseOwner: ga4PurchaseOutbox.purchaseOwner,
      ownerReason: ga4PurchaseOutbox.ownerReason,
      ambiguousAttempts: ga4PurchaseOutbox.ambiguousAttempts,
      heldReason: ga4PurchaseOutbox.heldReason,
      browserClaimId: ga4PurchaseOutbox.browserClaimId,
      browserDispatchedAt: ga4PurchaseOutbox.browserDispatchedAt,
      observedClaimAt: ga4PurchaseOutbox.observedClaimAt,
      observedDispatchedAt: ga4PurchaseOutbox.observedDispatchedAt,
    })
    .from(ga4PurchaseOutbox)
    .where(eq(ga4PurchaseOutbox.orderId, input.orderId))
    .limit(1);

  const config = await (deps.loadConfig ?? ((d: Db) => loadGa4ServerConfigOrNull(d)))(db);
  // D4 + N1: a server instance that cannot deliver right now (GA4 row
  // missing / disabled / no valid id or secret / consent unsatisfiable, or
  // unreadable) answers as shadow — the browser sends as before.
  const mode = purchaseModeNow(ga4ReadinessInput(config), deps.mode);
  const plan = planBrowserDecision({
    mode,
    order: found,
    row: row ?? null,
    consent: { consentAnalytics: found.consentAnalytics, consentMarketing: found.consentMarketing },
    consentPolicy: { consentRequired: config?.consentRequired ?? false, consentCategory: config?.consentCategory ?? null },
    attemptId: input.attemptId,
  });

  const decision = await (async (): Promise<BrowserDecision> => {
    switch (plan.action) {
      case "observe":
        // The outbox row is not touched: the observation is the page's own
        // fire-and-forget call.
        return { send: true, mode: "observe", reason: "shadow_observe" };
      case "legacy":
        return { send: true, mode: "legacy", reason: plan.reason };
      case "regrant":
        return { send: true, mode: "enforced", reason: "claim_retry", claimId: input.attemptId };
      case "claim": {
        if (await takeClaim(db, input.orderId, plan.kind, input.attemptId, now, mode)) {
          return { send: true, mode: "enforced", reason: "claimed", claimId: input.attemptId };
        }
        // Lost a race: another tab / request / the worker got there first.
        if (row) await markSeen(db, input.orderId, now);
        return DENY("already_claimed");
      }
      case "deny":
        if (row) await markSeen(db, input.orderId, now);
        return DENY(plan.reason);
    }
  })();
  // D1 server-side telemetry: every authorised decision, on the context row.
  await db.execute(sql`
    UPDATE ga4_purchase_context
    SET decision_requests = decision_requests + 1,
        decision_first_at = coalesce(decision_first_at, ${now.toISOString()}::timestamptz),
        decision_last_reason = ${decision.reason}
    WHERE order_id = ${input.orderId}::uuid`);
  return decision;
}

/**
 * gtag's event_callback fired for this claim. Idempotent: a replay, a
 * foreign claim id or an unknown order records nothing. NOT proof of GA4
 * receipt (gtag also calls it when its own event_timeout expires).
 */
export async function acknowledgeBrowserDispatch(
  db: Db,
  input: { orderId: string; token: string; claimId: string; elapsedMs?: number | null },
  now: Date = new Date(),
): Promise<{ recorded: boolean }> {
  if (!(await tokenOk(db, input.orderId, input.token))) return { recorded: false };
  const iso = now.toISOString();
  const elapsed = clampMs(input.elapsedMs);
  const result = await db.execute(sql`
    UPDATE ga4_purchase_outbox
    SET browser_dispatched_at = ${iso}::timestamptz,
        browser_dispatch_ms = ${elapsed},
        status = CASE WHEN status = 'browser_claimed' THEN 'browser_dispatched' ELSE status END,
        updated_at = ${iso}::timestamptz
    WHERE order_id = ${input.orderId}::uuid
      AND browser_claim_id = ${input.claimId}::uuid
      AND browser_dispatched_at IS NULL
    RETURNING id
  `);
  return { recorded: (result as unknown as { rows: unknown[] }).rows.length === 1 };
}

/**
 * Shadow mode, OBSERVED ONLY: the page decided to send (`claim`) / gtag's
 * callback fired (`dispatch`). Written only on post-0075 shadow rows, into
 * columns the enforceable claim never uses as authority. Never awaited by
 * the browser; never grants or consumes anything.
 */
export type DecisionClientOutcome = "answered_send" | "answered_deny" | "timeout" | "error";

export async function recordShadowObservation(
  db: Db,
  input: {
    orderId: string;
    token: string;
    phase: "claim" | "dispatch" | "decision";
    elapsedMs?: number | null;
    outcome?: DecisionClientOutcome | null;
    action?: "sent" | "suppressed" | null;
  },
  now: Date = new Date(),
): Promise<{ recorded: boolean }> {
  if (!(await tokenOk(db, input.orderId, input.token))) return { recorded: false };
  const iso = now.toISOString();
  if (input.phase === "decision") {
    // D1 client-side telemetry (any mode, any order with a token): the page's
    // own measurement, including requests it gave up on. First report wins.
    if (!input.outcome || !input.action) return { recorded: false };
    const r = await db.execute(sql`
      UPDATE ga4_purchase_context
      SET decision_client_outcome = ${input.outcome},
          decision_client_ms = ${clampMs(input.elapsedMs)},
          decision_client_action = ${input.action}
      WHERE order_id = ${input.orderId}::uuid AND decision_client_outcome IS NULL
      RETURNING order_id`);
    return { recorded: (r as unknown as { rows: unknown[] }).rows.length === 1 };
  }
  const set =
    input.phase === "claim"
      ? sql`observed_claim_at = coalesce(observed_claim_at, ${iso}::timestamptz)`
      : sql`observed_dispatched_at = coalesce(observed_dispatched_at, ${iso}::timestamptz),
            observed_dispatch_ms = coalesce(observed_dispatch_ms, ${clampMs(input.elapsedMs)})`;
  const result = await db.execute(sql`
    UPDATE ga4_purchase_outbox
    SET ${set},
        confirmation_seen_at = coalesce(confirmation_seen_at, ${iso}::timestamptz),
        updated_at = ${iso}::timestamptz
    WHERE order_id = ${input.orderId}::uuid
      AND mode = 'shadow'
      AND purchase_owner IS NOT NULL
    RETURNING id
  `);
  return { recorded: (result as unknown as { rows: unknown[] }).rows.length === 1 };
}

/** Whether `token` is this order's browser token (rate limiting runs on this). */
export async function tokenOk(db: Pick<DatabaseClient, "select">, orderId: string, token: string): Promise<boolean> {
  const [ctx] = await db
    .select({ tokenHash: ga4PurchaseContext.browserTokenHash })
    .from(ga4PurchaseContext)
    .where(eq(ga4PurchaseContext.orderId, orderId))
    .limit(1);
  return Boolean(ctx && browserTokenMatches(token, ctx.tokenHash));
}

function clampMs(v: number | null | undefined): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
  return Math.min(Math.round(v), 600_000);
}
