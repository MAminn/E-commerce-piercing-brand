import { eq } from "drizzle-orm";
import { ga4PurchaseContext, ga4PurchaseOutbox } from "#root/shared/database/drizzle/schema";
import type { DatabaseClient } from "#root/shared/database/drizzle/db";
import {
  effectiveGa4PurchaseOwner,
  ga4PurchaseStorageReady,
  purchaseModeNow,
  type Ga4PurchaseOwner,
} from "#root/shared/config/ga4-purchase-owner";
import { ga4ReadinessInput, loadGa4ServerConfig, type Ga4ServerConfig } from "./config";
import type { PurchaseSource } from "./eligibility";
import { createBrowserToken } from "./browser-token";
import { readConsentSnapshot, resolveGa4Identity, type BrowserGa4Identity, type Ga4CookieInput } from "./identifiers";
import { decidePurchaseOwner, initialOutboxStatus, type OwnerDecision } from "./ownership";

/**
 * Writes that run INSIDE the caller's order / payment transaction, so the
 * purchase row — and its owner — commit or roll back with the milestone.
 *
 * Each runs in a SAVEPOINT (a nested drizzle transaction) and never throws:
 * a failure here rolls back only the GA4 row, logs a fixed message (no data)
 * and lets the order commit. Losing one analytics row is recoverable and
 * shows up in the diagnostics gap count; losing an order is not.
 *
 * browser mode: no outbox row is ever written. The context row (GA4 ids and
 * the browser token hash, no PII) is written only when migration 0075 is in
 * place (ga4PurchaseStorageReady), so an order placed just before an
 * activation still has an owner decision and a claimable browser path.
 */

type Tx = Pick<DatabaseClient, "transaction">;

export type EnqueueResult = "enqueued" | "duplicate" | "skipped_browser_mode" | "error";

let kick: () => void = () => {};

/** Installed by the worker; called by callers AFTER their transaction commits. */
export function setGa4PurchaseWorkerKick(fn: () => void): void {
  kick = fn;
}

export function kickGa4PurchaseWorker(): void {
  try {
    kick();
  } catch {
    /* the interval picks it up */
  }
}

export interface EnqueueOutcomeDetail {
  result: EnqueueResult;
  decision: OwnerDecision | null;
  /** The mode the row was written in (server may be held back to shadow, D4). */
  mode: Ga4PurchaseOwner | null;
}


/**
 * Insert the order's single outbox row with its owner, decided here — once,
 * in the milestone's transaction — from the context captured at
 * order.create and the GA4 row's consent policy.
 */
export async function enqueueGa4PurchaseDetailedInTx(
  tx: Tx,
  input: { orderId: string; source: PurchaseSource; eligibleAt: Date },
  owner: Ga4PurchaseOwner = effectiveGa4PurchaseOwner(),
): Promise<EnqueueOutcomeDetail> {
  if (owner === "browser") return { result: "skipped_browser_mode", decision: null, mode: null };
  try {
    return await tx.transaction(async (sp) => {
      // Read in its own savepoint: if it fails, only that savepoint is
      // rolled back and the purchase is still recorded — fail closed.
      let config: Ga4ServerConfig | null = null;
      let configUnverified = false;
      try {
        config = await sp.transaction((cfg) => loadGa4ServerConfig(cfg as never));
      } catch {
        configUnverified = true;
      }
      // D4 + N1: server mode runs only while it can deliver — GA4 row present,
      // enabled, valid measurement id, API secret, consent satisfiable.
      // Otherwise (incl. a config that could not be read) this purchase is
      // recorded as shadow: the server never sends it, the browser does,
      // exactly as before. Re-evaluated at every enqueue (≤ 60 s cache).
      const mode = owner === "server" && !configUnverified ? purchaseModeNow(ga4ReadinessInput(config), "server") : owner === "server" ? "shadow" : owner;
      const [context] = await sp
        .select({
          gaClientId: ga4PurchaseContext.gaClientId,
          consentAnalytics: ga4PurchaseContext.consentAnalytics,
          consentMarketing: ga4PurchaseContext.consentMarketing,
          browserTokenHash: ga4PurchaseContext.browserTokenHash,
        })
        .from(ga4PurchaseContext)
        .where(eq(ga4PurchaseContext.orderId, input.orderId))
        .limit(1);
      const decision = decidePurchaseOwner({
        context: context ?? null,
        consentPolicy: {
          consentRequired: config?.consentRequired ?? false,
          consentCategory: config?.consentCategory ?? null,
        },
      });
      let status = initialOutboxStatus(mode === "server" ? "server" : "shadow", decision);
      let heldReason: string | null = status === "held" ? "consent_not_granted" : null;
      // D2, at the actual transition to paid: a browser-owned purchase with
      // no browser token can never be claimed. Held and counted, never
      // silently dropped (the activation guard keeps this to orders an old
      // instance created during a rolling activation).
      if (mode === "server" && decision.owner === "browser_fallback" && !context?.browserTokenHash) {
        status = "held";
        heldReason = "no_browser_token";
      }
      const inserted = await sp
        .insert(ga4PurchaseOutbox)
        .values({
          orderId: input.orderId,
          mode,
          source: input.source,
          status,
          heldReason,
          eligibleAt: input.eligibleAt,
          nextAttemptAt: input.eligibleAt,
          purchaseOwner: decision.owner,
          ownerReason: decision.reason,
          ownerDecidedAt: new Date(),
        })
        .onConflictDoNothing({ target: ga4PurchaseOutbox.orderId })
        .returning({ id: ga4PurchaseOutbox.id });
      return inserted.length > 0
        ? { result: "enqueued" as const, decision, mode }
        : { result: "duplicate" as const, decision: null, mode: null };
    });
  } catch {
    console.error(`[GA4 Purchase] enqueue failed (order ${input.orderId}, ${input.source}) — order kept, row not written`);
    return { result: "error", decision: null, mode: null };
  }
}

export async function enqueueGa4PurchaseInTx(
  tx: Tx,
  input: { orderId: string; source: PurchaseSource; eligibleAt: Date },
  owner: Ga4PurchaseOwner = effectiveGa4PurchaseOwner(),
): Promise<EnqueueResult> {
  return (await enqueueGa4PurchaseDetailedInTx(tx, input, owner)).result;
}

export interface CaptureResult {
  status: "captured" | "skipped_not_ready" | "error";
  /** The plaintext browser token — returned to the checkout once, never stored. */
  browserToken: string | null;
}

/**
 * Store the order's GA4 ids (validated, with their source), the consent
 * snapshot and the browser token hash, from the order.create request.
 */
export async function captureGa4PurchaseContextInTx(
  tx: Tx,
  input: {
    orderId: string;
    cookies: Ga4CookieInput;
    measurementId: string | null;
    browserIdentity?: BrowserGa4Identity | null;
  },
  owner: Ga4PurchaseOwner = effectiveGa4PurchaseOwner(),
  storageReady: boolean = ga4PurchaseStorageReady(),
): Promise<CaptureResult> {
  if (owner === "browser" && !storageReady) return { status: "skipped_not_ready", browserToken: null };
  const ids = resolveGa4Identity(input.cookies, input.measurementId, input.browserIdentity);
  const consent = readConsentSnapshot(input.cookies);
  const { token, hash } = createBrowserToken();
  try {
    const inserted = await tx.transaction(async (sp) =>
      sp
        .insert(ga4PurchaseContext)
        .values({
          orderId: input.orderId,
          gaClientId: ids.clientId,
          gaSessionId: ids.sessionId,
          gaSessionNumber: ids.sessionNumber,
          clientIdSource: ids.clientIdSource,
          sessionIdSource: ids.sessionIdSource,
          consentAnalytics: consent.analytics,
          consentMarketing: consent.marketing,
          browserTokenHash: hash,
          capturedMode: owner,
        })
        .onConflictDoNothing({ target: ga4PurchaseContext.orderId })
        .returning({ orderId: ga4PurchaseContext.orderId }),
    );
    return { status: "captured", browserToken: inserted.length > 0 ? token : null };
  } catch {
    console.error(`[GA4 Purchase] context capture failed (order ${input.orderId}) — order kept`);
    return { status: "error", browserToken: null };
  }
}
