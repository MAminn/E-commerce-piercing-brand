/**
 * GA4 purchase OWNERSHIP — who may deliver an order's GA4 `purchase`.
 * Pure and unit-tested; written once per order, inside the transaction of
 * the milestone that makes the order a purchase (enqueue.ts):
 *
 *   COD     — order creation
 *   online  — the transition to `paid`
 *
 * Owners:
 *   server            — the outbox worker sends it (server mode only). The
 *                       browser never sends it while the server may.
 *   browser_fallback  — the server has no valid GA4 client id for the order,
 *                       so it cannot attribute it. The confirmation page may
 *                       send it after an atomic claim (browser-claim.ts).
 *
 * Reasons (owner_reason):
 *   valid_client_id   → server
 *   consent_held      → server, status `held`: consent is required and not
 *                       granted, so NEITHER path may send it. Owned by the
 *                       server only so that the browser never does.
 *   missing_client_id → browser_fallback (context captured, no valid id)
 *   missing_context   → browser_fallback (no context row: the order was
 *                       placed before 0075 / while storage was not ready)
 *
 * In `shadow` mode the same decision is recorded as PROSPECTIVE ownership:
 * the row's mode is `shadow`, nothing acts on the owner, and the browser
 * keeps sending every purchase exactly as before.
 */

export type PurchaseOwner = "server" | "browser_fallback";
export type OwnerReason = "valid_client_id" | "consent_held" | "missing_client_id" | "missing_context";

export interface PurchaseConsentPolicy {
  consentRequired: boolean;
  consentCategory: string | null;
}

export interface ConsentSnapshotInput {
  consentAnalytics: boolean | null;
  consentMarketing: boolean | null;
}

/**
 * THE consent policy for the GA4 purchase, applied identically to the
 * server path (payload.ts) and to the browser fallback (browser-claim.ts):
 *
 *   - the GA4 row does not require consent → allowed (unknown included —
 *     the existing policy for unknown consent, unchanged)
 *   - it requires consent → allowed only on an explicit, unexpired grant of
 *     its category (`marketing`, otherwise `analytics`); denied AND unknown
 *     are both "not granted"
 */
export function purchaseConsentAllows(policy: PurchaseConsentPolicy, ctx: ConsentSnapshotInput | null): boolean {
  if (!policy.consentRequired) return true;
  const category = policy.consentCategory === "marketing" ? "marketing" : "analytics";
  return (category === "marketing" ? ctx?.consentMarketing : ctx?.consentAnalytics) === true;
}

export interface OwnerDecisionInput {
  /** NULL when no ga4_purchase_context row exists for the order. */
  context: (ConsentSnapshotInput & { gaClientId: string | null }) | null;
  consentPolicy: PurchaseConsentPolicy;
}

export interface OwnerDecision {
  owner: PurchaseOwner;
  reason: OwnerReason;
}

export function decidePurchaseOwner(input: OwnerDecisionInput): OwnerDecision {
  // Consent first: a purchase that may not be sent is never handed to the
  // browser, whatever its identifiers.
  if (!purchaseConsentAllows(input.consentPolicy, input.context)) {
    return { owner: "server", reason: "consent_held" };
  }
  if (!input.context) return { owner: "browser_fallback", reason: "missing_context" };
  if (!input.context.gaClientId) return { owner: "browser_fallback", reason: "missing_client_id" };
  return { owner: "server", reason: "valid_client_id" };
}

/** Initial outbox status for a NEW row, by effective mode and owner. */
export function initialOutboxStatus(mode: "shadow" | "server", decision: OwnerDecision): string {
  if (mode === "shadow") return "shadow";
  if (decision.reason === "consent_held") return "held";
  return decision.owner === "server" ? "pending" : "browser_fallback";
}
