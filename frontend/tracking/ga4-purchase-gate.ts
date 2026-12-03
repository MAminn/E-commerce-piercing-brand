/**
 * The browser side of the per-order GA4 purchase decision (backend:
 * backend/pixel-tracking/ga4-purchase/browser-claim.ts). Pure: every effect
 * is injected, so the whole sequence is unit-tested.
 *
 * For the order's Purchase, the GA4 tag (google-ga4-adapter.ts) calls
 * runGa4PurchaseGate instead of gtag directly. In EVERY mode:
 *
 *   1. read the order's token record (saved by checkout)
 *   2. ask the backend — the server's CURRENT mode decides, never the mode
 *      this page was rendered in — and, where needed, take the order's one
 *      claim atomically (same attempt id on a retry, so a lost answer is
 *      granted again rather than refused)
 *   3. only after `send`: gtag('event', 'purchase', …)
 *   4. enforced claim → gtag event_callback → acknowledgement
 *      shadow (observe) → fire-and-forget observation calls, never awaited
 *   5. fire-and-forget decision telemetry: round trip, outcome, action
 *
 * Latency budget (Gate 1 D1). Browser- and shadow-rendered pages: ONE
 * request, at most DECISION_BUDGET_MS (1.5 s). Server-rendered pages:
 * up to two requests of SERVER_PAGE_TRY_MS — their no-answer outcome is
 * "do not send", so a longer wait only buys delivery.
 *
 * No answer (timeout / failure). The page's mode flag is NOT a reason to
 * send: it may be stale (activation, rollback, rolling deployment). The
 * page sends only when the order's CREATION-TIME hint proves the server can
 * never own it: a cash-on-delivery order whose purchase was recorded in
 * browser mode (no server row exists) or shadow mode (the server never
 * sends shadow rows). Everything else — online payments (their owner is
 * decided only when paid, possibly by a server-mode instance), orders
 * created in server mode, no hint — is not sent. Trade-off: a slow decision
 * can cost those purchases; it can never duplicate one with the server.
 *
 * No token at all (order placed by an older checkout, storage and memory
 * both unavailable): there is nothing to ask with. A server-rendered page
 * sends nothing; any other page sends as before (unchanged behaviour).
 *
 * Meta is not involved: the Meta pixel and the /api/track beacon receive the
 * same Purchase event as before, immediately, whatever GA4 decides.
 */
import type { Ga4PurchaseTokenRecord } from "./ga4-purchase-token";

export type PageMode = "browser" | "shadow" | "server";

export interface GateDecision {
  send: boolean;
  mode: "enforced" | "observe" | "legacy" | "none";
  reason: string;
  claimId?: string;
}

export type DecisionTelemetry = {
  orderId: string;
  token: string;
  phase: "decision";
  elapsedMs: number;
  outcome: "answered_send" | "answered_deny" | "timeout" | "error";
  action: "sent" | "suppressed";
};

export interface Ga4PurchaseGateDeps {
  /** trackingFlags.ga4PurchaseMode — selects the latency budget; never a reason to send. */
  pageMode: PageMode | undefined;
  readRecord(orderId: string): Ga4PurchaseTokenRecord | null;
  clearToken(orderId: string): void;
  /** Throws / rejects when no answer was obtained. */
  decide(input: { orderId: string; token: string; attemptId: string }): Promise<GateDecision>;
  ack(input: { orderId: string; token: string; claimId: string; elapsedMs: number }): Promise<unknown>;
  observe(
    input: { orderId: string; token: string; phase: "claim" | "dispatch"; elapsedMs?: number } | DecisionTelemetry,
  ): Promise<unknown>;
  newAttemptId(): string;
  now(): number;
  /** Overrides (tests). */
  decisionBudgetMs?: number;
  serverPageTryMs?: number;
}

export interface GateOutcome {
  sent: boolean;
  via: "enforced" | "observe" | "legacy" | "timeout_safe_hint" | "fallback_no_token" | "none";
  reason: string;
}

/** Calls gtag; `onDispatched` (if given) must be wired to event_callback. */
export type SendPurchase = (onDispatched?: () => void) => void;

export const DECISION_BUDGET_MS = 1500;
export const SERVER_PAGE_TRY_MS = 2500;
const SERVER_PAGE_TRIES = 2;

class DecisionTimeout extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DecisionTimeout("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function once(fn: () => void): () => void {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    try {
      fn();
    } catch {
      /* never let tracking throw into gtag */
    }
  };
}

const fireAndForget = (fn: () => Promise<unknown>) => {
  try {
    fn().catch(() => {});
  } catch {
    /* observation only */
  }
};

/** Whether a no-answer may send: only when the server can provably never own this purchase. */
export function timeoutMaySend(record: Pick<Ga4PurchaseTokenRecord, "mode" | "cod">): boolean {
  return record.cod === true && (record.mode === "browser" || record.mode === "shadow");
}

export async function runGa4PurchaseGate(orderId: string, send: SendPurchase, deps: Ga4PurchaseGateDeps): Promise<GateOutcome> {
  const record = deps.readRecord(orderId);
  if (!record) {
    if (deps.pageMode === "server") return { sent: false, via: "none", reason: "no_token" };
    send();
    return { sent: true, via: "fallback_no_token", reason: "no_token" };
  }
  const token = record.token;
  const report = (t: Omit<DecisionTelemetry, "orderId" | "token" | "phase">) =>
    fireAndForget(() => deps.observe({ orderId, token, phase: "decision", ...t }));

  const attemptId = deps.newAttemptId();
  const serverPage = deps.pageMode === "server";
  const tries = serverPage ? SERVER_PAGE_TRIES : 1;
  const tryMs = serverPage ? (deps.serverPageTryMs ?? SERVER_PAGE_TRY_MS) : (deps.decisionBudgetMs ?? DECISION_BUDGET_MS);
  const t0 = deps.now();
  let decision: GateDecision | null = null;
  let lastFailure: "timeout" | "error" = "error";
  for (let i = 0; i < tries && !decision; i++) {
    try {
      decision = await withTimeout(deps.decide({ orderId, token, attemptId }), tryMs);
    } catch (e) {
      lastFailure = e instanceof DecisionTimeout ? "timeout" : "error";
      decision = null;
    }
  }
  const elapsedMs = Math.max(0, deps.now() - t0);

  if (!decision) {
    const maySend = timeoutMaySend(record);
    if (maySend) send();
    report({ elapsedMs, outcome: lastFailure, action: maySend ? "sent" : "suppressed" });
    deps.clearToken(orderId);
    return maySend
      ? { sent: true, via: "timeout_safe_hint", reason: `decision_${lastFailure}` }
      : { sent: false, via: "none", reason: `decision_${lastFailure}_server_possible` };
  }

  if (!decision.send) {
    report({ elapsedMs, outcome: "answered_deny", action: "suppressed" });
    deps.clearToken(orderId);
    return { sent: false, via: "none", reason: decision.reason };
  }

  if (decision.mode === "enforced") {
    // A claim without its id cannot be acknowledged: treat as no permission.
    if (!decision.claimId) {
      report({ elapsedMs, outcome: "answered_deny", action: "suppressed" });
      return { sent: false, via: "none", reason: "malformed_claim" };
    }
    const claimId = decision.claimId;
    const tSend = deps.now();
    send(
      once(() => {
        fireAndForget(() =>
          deps.ack({ orderId, token, claimId, elapsedMs: Math.max(0, deps.now() - tSend) }).then(() => deps.clearToken(orderId)),
        );
      }),
    );
    report({ elapsedMs, outcome: "answered_send", action: "sent" });
    // The token stays until the acknowledgement (or the TTL purge).
    return { sent: true, via: "enforced", reason: decision.reason };
  }

  if (decision.mode === "observe") {
    const tSend = deps.now();
    // The purchase goes first; the observations never delay or gate it.
    send(
      once(() => {
        fireAndForget(() => deps.observe({ orderId, token, phase: "dispatch", elapsedMs: Math.max(0, deps.now() - tSend) }));
      }),
    );
    fireAndForget(() => deps.observe({ orderId, token, phase: "claim" }));
    report({ elapsedMs, outcome: "answered_send", action: "sent" });
    // D7: the stored token is obsolete now (the closures keep their copy).
    deps.clearToken(orderId);
    return { sent: true, via: "observe", reason: decision.reason };
  }

  // legacy — sent exactly as before.
  send();
  report({ elapsedMs, outcome: "answered_send", action: "sent" });
  deps.clearToken(orderId);
  return { sent: true, via: "legacy", reason: decision.reason };
}
