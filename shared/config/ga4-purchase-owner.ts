/**
 * GA4_PURCHASE_OWNER — who sends the GA4 `purchase` event.
 *
 *   browser (DEFAULT, and any unknown value) — today's behaviour, unchanged:
 *            gtag on /order-confirmation sends it; the server sends nothing
 *            to GA4 and never touches the GA4 purchase tables.
 *   shadow — the browser still sends it; the server ALSO records a purchase
 *            candidate per verified order (and prepares its payload) but
 *            sends ZERO requests to GA4. For comparing coverage first.
 *   server — the server sends it from the verified order through the
 *            durable outbox; the browser stops sending the GA4 `purchase`
 *            only. Every other GA4 browser event, the Meta pixel, the
 *            /api/track beacon and Meta CAPI are unchanged in every mode.
 *
 * Rollback: set GA4_PURCHASE_OWNER=browser (or remove it) and restart.
 *
 * The REQUESTED mode comes from the env; the EFFECTIVE mode is what the app
 * actually runs. It stays `browser` until the boot readiness check
 * (backend/pixel-tracking/ga4-purchase/readiness.ts) has confirmed the
 * outbox tables and their unique index exist, so a missing migration can
 * never leave a purchase owned by nobody or break checkout. Both the server
 * paths and the flag sent to the browser read the EFFECTIVE mode.
 *
 * Dependency-free on purpose: read by server code and by the SSR flag
 * builder (shared/config/tracking-flags.ts).
 */
export type Ga4PurchaseOwner = "browser" | "shadow" | "server";

export function readGa4PurchaseOwner(
  env: Record<string, string | undefined> = process.env,
): Ga4PurchaseOwner {
  const v = (env.GA4_PURCHASE_OWNER ?? "").trim().toLowerCase();
  return v === "shadow" || v === "server" ? v : "browser";
}

let effective: Ga4PurchaseOwner = "browser";
let effectiveSince: Date | null = null;

/** The mode the app is running — `browser` until readiness confirmed more. */
export function effectiveGa4PurchaseOwner(): Ga4PurchaseOwner {
  return effective;
}

/** Set by the boot readiness check only (and by tests). */
export function setEffectiveGa4PurchaseOwner(owner: Ga4PurchaseOwner, at: Date = new Date()): void {
  if (owner !== effective) effectiveSince = owner === "browser" ? null : at;
  effective = owner;
}

/**
 * When THIS PROCESS started running the current non-browser mode (null in
 * `browser`). In-memory only: it restarts with every boot / redeploy — see
 * the restart caveat in backend/pixel-tracking/ga4-purchase/README.md.
 * Used by the diagnostics gap baseline.
 */
export function effectiveGa4PurchaseOwnerSince(): Date | null {
  return effectiveSince;
}

/**
 * Whether the GA4 purchase tables INCLUDING migration 0075 are in place,
 * checked at boot in every mode (readiness.ts). In `browser` mode this lets
 * order.create keep the per-order context (GA4 ids + the browser capability
 * token) so an order placed just before an activation or a rollback still
 * has an owner decision and a claimable browser path. A non-browser
 * effective mode implies it.
 */
let storageReady = false;

export function ga4PurchaseStorageReady(): boolean {
  return storageReady || effective !== "browser";
}

/** Set by the boot readiness check only (and by tests). */
export function setGa4PurchaseStorageReady(ready: boolean): void {
  storageReady = ready;
}

/**
 * Whether the browser should send GA4 `purchase` itself — the PAGE-LEVEL
 * hint only. The confirmation page asks the backend for a per-order decision
 * in every mode (frontend/tracking/ga4-purchase-gate.ts); this value is used
 * only when that decision cannot be obtained.
 */
export function browserSendsGa4Purchase(owner: Ga4PurchaseOwner = ga4PurchaseModeForPages()): boolean {
  return owner !== "server";
}

// ─── Consent readiness (Gate 1 D4) ──────────────────────────────────────────

/**
 * Whether this build ships a FUNCTIONAL consent mechanism — a mounted UI
 * through which a shopper can actually grant consent. Today none exists:
 * frontend/contexts/ConsentContext.tsx and ConsentBanner are not mounted
 * anywhere (test-enforced: shared/config/__tests__/ga4-consent-mechanism.test.ts).
 *
 * A code constant on purpose, not an env var or a DB setting: it can only
 * change together with the code that mounts a consent UI, and no runtime
 * configuration can turn it on.
 */
export const GA4_CONSENT_MECHANISM_AVAILABLE = false;

// ─── Server-mode readiness (Gate 1 D4 + N1) ─────────────────────────────────

/**
 * What server mode needs from the GA4 row to deliver anything. The API
 * secret itself never enters this module — only whether one is present.
 */
export interface Ga4ServerReadinessInput {
  enabled: boolean;
  measurementId: string | null;
  apiSecretPresent: boolean;
  consentRequired: boolean;
}

/** GA4 web-stream measurement id, as gtag.js and Measurement Protocol use it. */
export const GA4_MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,20}$/i;

export type Ga4ServerBlocker =
  | "ga4_config_missing"
  | "ga4_config_check_failed"
  | "ga4_disabled"
  | "ga4_measurement_id_invalid"
  | "ga4_api_secret_missing"
  | "consent_required_without_consent_mechanism";

/**
 * Why server mode cannot run with this GA4 configuration (empty = it can).
 * `null` config = no GA4 row. A configuration that could not be read is
 * reported by the caller as `ga4_config_check_failed` (fail closed).
 */
export function ga4ServerModeBlockers(cfg: Ga4ServerReadinessInput | null | undefined): Ga4ServerBlocker[] {
  if (!cfg) return ["ga4_config_missing"];
  const out: Ga4ServerBlocker[] = [];
  if (!cfg.enabled) out.push("ga4_disabled");
  if (!cfg.measurementId || !GA4_MEASUREMENT_ID_PATTERN.test(cfg.measurementId.trim())) out.push("ga4_measurement_id_invalid");
  if (!cfg.apiSecretPresent) out.push("ga4_api_secret_missing");
  if (cfg.consentRequired && !GA4_CONSENT_MECHANISM_AVAILABLE) out.push("consent_required_without_consent_mechanism");
  return out;
}

/**
 * The mode a purchase is handled in RIGHT NOW, from the live GA4 row (≤ 60 s
 * cache). `server` is held back to `shadow` while server mode could not
 * deliver: GA4 row missing / disabled / without a valid measurement id or
 * API secret, or consent required while nobody can grant it. Shadow keeps
 * the browser sending every purchase exactly as before, so a configuration
 * problem can never turn into silently held (lost) purchases. Evaluated at
 * every enqueue and every confirmation-page decision, so changing the GA4
 * row at runtime cannot bypass the boot guard.
 */
export function purchaseModeNow(
  cfg: Ga4ServerReadinessInput | null | undefined,
  boot: Ga4PurchaseOwner = effective,
): Ga4PurchaseOwner {
  if (boot === "server" && ga4ServerModeBlockers(cfg).length > 0) return "shadow";
  return boot;
}

// Runtime snapshot of the blockers, refreshed whenever the GA4 row is read
// (loadGa4ServerConfig: worker ticks every 15 s, every enqueue and decision).
// null = never verified in this process → fail closed.
let runtimeBlockers: string[] | null = null;
let runtimeBlockersAt: Date | null = null;

/** Records the latest verification result; logs when server readiness changes. */
export function noteGa4ServerReadiness(blockers: readonly string[], at: Date = new Date()): void {
  const next = [...blockers];
  const changed = runtimeBlockers === null || runtimeBlockers.join(",") !== next.join(",");
  if (changed && effective === "server") {
    if (next.length > 0) {
      console.error(
        `[GA4 Purchase] server mode blocked at runtime (${next.join(", ")}) — new purchases are recorded in shadow mode; the browser keeps sending`,
      );
    } else if (runtimeBlockers !== null && runtimeBlockers.length > 0) {
      console.info("[GA4 Purchase] server mode readiness restored");
    }
  }
  runtimeBlockers = next;
  runtimeBlockersAt = at;
}

export function ga4ServerReadinessSnapshot(): { blockers: string[] | null; at: Date | null } {
  return { blockers: runtimeBlockers ? [...runtimeBlockers] : null, at: runtimeBlockersAt };
}

/** Tests only. */
export function resetGa4ServerReadiness(): void {
  runtimeBlockers = null;
  runtimeBlockersAt = null;
}

/**
 * The page-level mode for the SSR tracking flags: the effective mode, held
 * back to `shadow` while the latest verification found a blocker or none
 * has happened yet. The per-order backend decision stays authoritative.
 */
export function ga4PurchaseModeForPages(): Ga4PurchaseOwner {
  if (effective !== "server") return effective;
  return runtimeBlockers !== null && runtimeBlockers.length === 0 ? "server" : "shadow";
}
