import { z } from "zod";
import { Effect } from "effect";
import { TRPCError } from "@trpc/server";
import { t, adminProcedure, publicProcedure, provideDatabase } from "#root/shared/trpc/server";
import { runBackendEffect, serializeBackendEffectResult } from "#root/shared/backend/effect";
import { query } from "#root/shared/database/drizzle/db";
import { effectiveGa4PurchaseOwner, ga4PurchaseStorageReady } from "#root/shared/config/ga4-purchase-owner";
import { getGa4PurchaseDiagnostics } from "./diagnostics";
import {
  acknowledgeBrowserDispatch,
  recordShadowObservation,
  requestBrowserPurchaseDecision,
  tokenOk,
} from "./browser-claim";
import { ga4BrowserIpLimited, ga4BrowserOrderLimited, ga4BrowserUnauthorizedLimited } from "./rate-limit";
import { overrideGa4PurchaseOwner } from "./owner-override";

/**
 * Admin diagnostics + owner override, and the confirmation page's three
 * public calls. The public calls are authorised by the per-order browser
 * token (browser-token.ts), never by the order id alone; they answer only
 * whether this browser may send, and never return order data.
 */
const orderRef = {
  orderId: z.string().uuid(),
  // Shape-checked again (exactly 32 base64url chars) before any comparison.
  token: z.string().min(1).max(64),
};
const elapsedMs = z.number().finite().min(0).max(600_000).nullish();

const tooMany = () => new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many requests" });

/**
 * Rate limits + authorisation for the three public calls (rate-limit.ts):
 * the per-IP cap first (no database work beyond it), then the token check;
 * a failed check counts only against the caller's IP, a passed one against
 * the order. So nobody without the token can use up an order's allowance.
 */
async function guardBrowserCall(
  ctx: { db?: unknown; ipAddress?: string | null },
  orderId: string,
  token: string,
): Promise<"authorized" | "unauthorized" | "not_ready"> {
  if (ga4BrowserIpLimited(ctx.ipAddress)) throw tooMany();
  // Without 0075 there is no token to check (browser mode only): the
  // handlers answer "legacy" / "not recorded" without reading anything.
  if (!ga4PurchaseStorageReady()) return "not_ready";
  if (!(await tokenOk(ctx.db as never, orderId, token))) {
    if (ga4BrowserUnauthorizedLimited(ctx.ipAddress)) throw tooMany();
    return "unauthorized";
  }
  if (ga4BrowserOrderLimited(orderId)) throw tooMany();
  return "authorized";
}

const UNAUTHORIZED_DECISION = { success: true as const, result: { send: false, mode: "none" as const, reason: "unauthorized" as const } };
const NOT_RECORDED = { success: true as const, result: { recorded: false } };

export const ga4PurchaseRouter = t.router({
  /** Admin, read-only. In browser mode without 0075 the tables may be incomplete: report the mode only. */
  diagnostics: adminProcedure
    .input(z.object({ windowDays: z.number().int().min(1).max(90).optional() }).optional())
    .query(async ({ ctx, input }) => {
      return await runBackendEffect(
        Effect.gen(function* () {
          if (effectiveGa4PurchaseOwner() === "browser" && !ga4PurchaseStorageReady()) {
            return { effectiveOwner: "browser" as const, note: "GA4 purchase is browser-owned; no server rows are written." };
          }
          return yield* query((db) => getGa4PurchaseDiagnostics(db, input?.windowDays ?? 7));
        }).pipe(provideDatabase(ctx)),
      ).then(serializeBackendEffectResult);
    }),

  /**
   * Per-order decision + atomic claim (see browser-claim.ts). `attemptId` is
   * the page's one-off id for this attempt: a retried request with the same
   * id gets the same claim back instead of a refusal.
   */
  browserDecision: publicProcedure
    .input(z.object({ ...orderRef, attemptId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      if ((await guardBrowserCall(ctx, input.orderId, input.token)) === "unauthorized") return UNAUTHORIZED_DECISION;
      return await runBackendEffect(
        query((db) =>
          requestBrowserPurchaseDecision(db, input, {
            mode: effectiveGa4PurchaseOwner(),
            storageReady: ga4PurchaseStorageReady(),
          }),
        ).pipe(provideDatabase(ctx)),
      ).then(serializeBackendEffectResult);
    }),

  /** gtag event_callback fired for the claim. Idempotent; not proof of GA4 receipt. */
  browserAck: publicProcedure
    .input(z.object({ ...orderRef, claimId: z.string().uuid(), elapsedMs }))
    .mutation(async ({ ctx, input }) => {
      if ((await guardBrowserCall(ctx, input.orderId, input.token)) !== "authorized") return NOT_RECORDED;
      return await runBackendEffect(
        query((db) => acknowledgeBrowserDispatch(db, input)).pipe(provideDatabase(ctx)),
      ).then(serializeBackendEffectResult);
    }),

  /**
   * Observed only, never awaited by the page: shadow `claim` / `dispatch`
   * observations, and (any mode) the page's own `decision` telemetry —
   * round trip, outcome (incl. timeouts) and what it then did (Gate 1 D1).
   */
  browserObserve: publicProcedure
    .input(
      z.object({
        ...orderRef,
        phase: z.enum(["claim", "dispatch", "decision"]),
        elapsedMs,
        outcome: z.enum(["answered_send", "answered_deny", "timeout", "error"]).nullish(),
        action: z.enum(["sent", "suppressed"]).nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if ((await guardBrowserCall(ctx, input.orderId, input.token)) !== "authorized") return NOT_RECORDED;
      return await runBackendEffect(
        query((db) => recordShadowObservation(db, input)).pipe(provideDatabase(ctx)),
      ).then(serializeBackendEffectResult);
    }),

  /** Explicit, logged owner change (owner-override.ts). */
  overrideOwner: adminProcedure
    .input(
      z.object({
        orderId: z.string().uuid(),
        to: z.enum(["server", "browser_fallback"]),
        note: z.string().trim().min(3).max(500),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const actor = `${ctx.clientSession.role}:${ctx.clientSession.email}`;
      return await runBackendEffect(
        query((db) => overrideGa4PurchaseOwner(db, { orderId: input.orderId, to: input.to, note: input.note, actor })).pipe(
          provideDatabase(ctx),
        ),
      ).then(serializeBackendEffectResult);
    }),
});
