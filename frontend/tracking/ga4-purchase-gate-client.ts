import { v4 } from "uuid";
import { trpc } from "#root/shared/trpc/client";
import type { Ga4PurchaseGateDeps, GateDecision, PageMode } from "./ga4-purchase-gate";
import { clearGa4PurchaseToken, purgeExpiredGa4PurchaseTokens, readGa4PurchaseTokenRecord } from "./ga4-purchase-token";

/** The real dependencies of the GA4 purchase gate: tRPC + this tab's storage. */

const storages = () => {
  const get = (name: "localStorage" | "sessionStorage") => {
    try {
      return typeof window === "undefined" ? null : window[name];
    } catch {
      return null;
    }
  };
  return { local: get("localStorage"), session: get("sessionStorage") };
};

type Envelope<T> = { success: true; result: T } | { success: false; error?: unknown };

function unwrap<T>(response: unknown): T {
  const r = response as Envelope<T> | null;
  if (!r || r.success !== true) throw new Error("ga4_decision_unavailable");
  return r.result;
}

export function createGa4PurchaseGateDeps(pageMode: PageMode | undefined): Ga4PurchaseGateDeps {
  // D7: leftovers (a claim whose gtag callback never came, a page closed
  // before its decision) are dropped once past their TTL.
  purgeExpiredGa4PurchaseTokens(storages());
  return {
    pageMode,
    readRecord: (orderId) => readGa4PurchaseTokenRecord(storages(), orderId),
    clearToken: (orderId) => clearGa4PurchaseToken(storages(), orderId),
    decide: async (input) => unwrap<GateDecision>(await trpc.pixelTracking.ga4Purchase.browserDecision.mutate(input)),
    ack: (input) => trpc.pixelTracking.ga4Purchase.browserAck.mutate(input),
    observe: (input) => trpc.pixelTracking.ga4Purchase.browserObserve.mutate(input),
    newAttemptId: () => {
      try {
        return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : v4();
      } catch {
        return v4();
      }
    },
    now: () => Date.now(),
  };
}
