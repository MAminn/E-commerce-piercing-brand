import { afterEach, describe, expect, it, vi } from "vitest";
import {
  browserSendsGa4Purchase,
  effectiveGa4PurchaseOwner,
  ga4PurchaseStorageReady,
  readGa4PurchaseOwner,
  setEffectiveGa4PurchaseOwner,
  setGa4PurchaseStorageReady,
  resetGa4ServerReadiness,
  ga4ServerReadinessSnapshot,
} from "#root/shared/config/ga4-purchase-owner";
import { readClientTrackingFlags } from "#root/shared/config/tracking-flags";
import { initGa4PurchaseOwner } from "../readiness";
import { enqueueGa4PurchaseInTx, captureGa4PurchaseContextInTx } from "../enqueue";
import { runGa4PurchaseTick } from "../worker";
import { readGa4MpMode, shouldServerSendToGa4 } from "#root/backend/pixel-tracking/ga4-ownership";

afterEach(() => {
  setEffectiveGa4PurchaseOwner("browser");
  setGa4PurchaseStorageReady(false);
  resetGa4ServerReadiness();
});

const SECRET = "boot-test-secret-must-never-be-logged";

// 0069 (tables + unique index) and 0075 (11 outbox + 6 context columns, owner
// trigger); the activation guard's two queries answer from `guard`.
const queryText = (q: unknown) =>
  JSON.stringify((q as { queryChunks?: unknown[] })?.queryChunks ?? q);
const readyDb = (
  ready: boolean,
  with0075 = ready,
  guard: {
    unpaidWithoutToken?: number;
    consentRequired?: boolean;
    /** N1: the GA4 row; `null` = no row; "throw" = the read fails. */
    ga4?: { enabled?: boolean; pixelId?: string | null; hasSecret?: boolean } | null | "throw";
  } = {},
) => ({
  execute: vi.fn(async (q: unknown) => {
    const text = queryText(q);
    if (text.includes("payment_method <> 'cod'")) return { rows: [{ n: guard.unpaidWithoutToken ?? 0 }] };
    if (text.includes("FROM pixel_config")) {
      if (guard.ga4 === "throw") throw new Error(`connection reset (${SECRET})`);
      if (guard.ga4 === null) return { rows: [] };
      const g = guard.ga4 ?? {};
      // the probe returns has_api_secret, never the secret
      return {
        rows: [
          {
            consent_required: guard.consentRequired ?? false,
            consent_category: null,
            enabled: g.enabled ?? true,
            pixel_id: g.pixelId === undefined ? "G-BOOT12345" : g.pixelId,
            has_api_secret: g.hasSecret ?? true,
          },
        ],
      };
    }
    return {
      rows: [
        {
          outbox: ready,
          context: ready,
          unique_idx: ready,
          outbox_cols: with0075 ? 11 : 0,
          context_cols: with0075 ? 6 : 0,
          owner_guard: with0075,
        },
      ],
    };
  }),
});

describe("GA4_PURCHASE_OWNER", () => {
  it("defaults to browser; only exact shadow/server values switch it", () => {
    expect(readGa4PurchaseOwner({})).toBe("browser");
    expect(readGa4PurchaseOwner({ GA4_PURCHASE_OWNER: "" })).toBe("browser");
    expect(readGa4PurchaseOwner({ GA4_PURCHASE_OWNER: "Server " })).toBe("server");
    expect(readGa4PurchaseOwner({ GA4_PURCHASE_OWNER: "shadow" })).toBe("shadow");
    expect(readGa4PurchaseOwner({ GA4_PURCHASE_OWNER: "legacy_all" })).toBe("browser");
    expect(readGa4PurchaseOwner({ GA4_PURCHASE_OWNER: "true" })).toBe("browser");
  });

  it("is browser until the boot readiness check confirms more", () => {
    expect(effectiveGa4PurchaseOwner()).toBe("browser");
    expect(readClientTrackingFlags({}).ga4BrowserPurchase).toBe(true);
  });

  it("the browser keeps sending purchase in browser and shadow mode, stops only in server mode", () => {
    expect(browserSendsGa4Purchase("browser")).toBe(true);
    expect(browserSendsGa4Purchase("shadow")).toBe(true);
    expect(browserSendsGa4Purchase("server")).toBe(false);
  });

  it("server mode with the migration in place: browser flag off", async () => {
    const r = await initGa4PurchaseOwner(readyDb(true) as never, { GA4_PURCHASE_OWNER: "server" });
    expect(r).toMatchObject({ requested: "server", effective: "server" });
    expect(readClientTrackingFlags({}).ga4BrowserPurchase).toBe(false);
  });

  it("server mode WITHOUT the migration falls back to browser — the purchase is never orphaned", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await initGa4PurchaseOwner(readyDb(false) as never, { GA4_PURCHASE_OWNER: "server" });
    expect(r.effective).toBe("browser");
    expect(r.readiness?.missing).toContain("unique index ga4_purchase_outbox_order_id_idx");
    expect(readClientTrackingFlags({}).ga4BrowserPurchase).toBe(true);
    err.mockRestore();
  });

  it("server mode with 0069 but WITHOUT 0075 falls back to browser (ownership columns / trigger missing)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await initGa4PurchaseOwner(readyDb(true, false) as never, { GA4_PURCHASE_OWNER: "server" });
    expect(r.effective).toBe("browser");
    expect(r.readiness?.missing).toEqual(
      expect.arrayContaining(["0075 ownership columns on ga4_purchase_outbox", "trigger ga4_purchase_outbox_owner_guard"]),
    );
    expect(ga4PurchaseStorageReady()).toBe(false);
    err.mockRestore();
  });

  it("server mode is held in SHADOW while payable online orders lack a browser token (D2)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const r = await initGa4PurchaseOwner(readyDb(true, true, { unpaidWithoutToken: 3 }) as never, { GA4_PURCHASE_OWNER: "server" });
    expect(r.effective).toBe("shadow");
    expect(r.guard).toMatchObject({ unpaidOnlineWithoutToken: 3, blockers: ["unpaid_online_orders_without_token:3"] });
    expect(err.mock.calls.flat().join(" ")).toContain("unpaid_online_orders_without_token:3");
    expect(readClientTrackingFlags({}).ga4BrowserPurchase).toBe(true);
    // cleared → server
    const ok = await initGa4PurchaseOwner(readyDb(true, true, { unpaidWithoutToken: 0 }) as never, { GA4_PURCHASE_OWNER: "server" });
    expect(ok.effective).toBe("server");
    expect(ok.guard?.blockers).toEqual([]);
    err.mockRestore();
    info.mockRestore();
  });

  it("server mode is held in SHADOW while consent is required and no consent mechanism exists (D4); the policy is logged", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const r = await initGa4PurchaseOwner(readyDb(true, true, { consentRequired: true }) as never, { GA4_PURCHASE_OWNER: "server" });
    expect(r.effective).toBe("shadow");
    expect(r.guard?.blockers).toEqual(["consent_required_without_consent_mechanism"]);
    expect(info.mock.calls.flat().join(" ")).toContain("consent policy: required=true");
    expect(info.mock.calls.flat().join(" ")).toContain("consent mechanism=none");
    // shadow requested: no guard needed, still logged
    info.mockClear();
    const sh = await initGa4PurchaseOwner(readyDb(true, true, { consentRequired: true }) as never, { GA4_PURCHASE_OWNER: "shadow" });
    expect(sh.effective).toBe("shadow");
    expect(info.mock.calls.flat().join(" ")).toContain("consent policy: required=true");
    err.mockRestore();
    info.mockRestore();
  });

  it("N1: server mode is held in SHADOW when the GA4 row is missing, disabled, has an invalid measurement id or no API secret", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const cases: Array<[NonNullable<Parameters<typeof readyDb>[2]>["ga4"], string[]]> = [
      [null, ["ga4_config_missing"]],
      [{ enabled: false }, ["ga4_disabled"]],
      [{ pixelId: "UA-1234-1" }, ["ga4_measurement_id_invalid"]],
      [{ pixelId: null }, ["ga4_measurement_id_invalid"]],
      [{ hasSecret: false }, ["ga4_api_secret_missing"]],
      [{ enabled: false, hasSecret: false }, ["ga4_disabled", "ga4_api_secret_missing"]],
      ["throw", ["ga4_config_check_failed"]],
    ];
    for (const [ga4, blockers] of cases) {
      err.mockClear();
      const r = await initGa4PurchaseOwner(readyDb(true, true, { ga4 }) as never, { GA4_PURCHASE_OWNER: "server" });
      expect(r.effective, JSON.stringify(ga4)).toBe("shadow");
      expect(r.guard?.blockers).toEqual(blockers);
      expect(err.mock.calls.flat().join(" ")).toContain(`activation guard blocks it (${blockers.join(", ")})`);
      // browser purchase delivery is preserved: pages render as shadow
      expect(readClientTrackingFlags({})).toMatchObject({ ga4BrowserPurchase: true, ga4PurchaseMode: "shadow" });
      expect(ga4ServerReadinessSnapshot().blockers).toEqual(blockers);
    }
    // no log line ever carries the secret (the probe returns a boolean; errors are not echoed)
    const logged = [...err.mock.calls, ...info.mock.calls].flat().join(" ");
    expect(logged).not.toContain(SECRET);
    err.mockRestore();
    info.mockRestore();
  });

  it("N1: the startup log states server-mode readiness in every mode, with flags only", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await initGa4PurchaseOwner(readyDb(true, true, { ga4: { hasSecret: false } }) as never, { GA4_PURCHASE_OWNER: "shadow" });
    expect(info.mock.calls.flat().join(" ")).toContain(
      "server-mode readiness: ga4_api_secret_missing (GA4 row enabled=true measurement_id=valid api_secret=missing)",
    );
    info.mockClear();
    await initGa4PurchaseOwner(readyDb(true, true) as never, {});
    expect(info.mock.calls.flat().join(" ")).toContain("server-mode readiness: ok");
    info.mockRestore();
  });

  it("N1: a complete GA4 row lets server mode through and records a clean runtime snapshot", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const r = await initGa4PurchaseOwner(readyDb(true, true) as never, { GA4_PURCHASE_OWNER: "server" });
    expect(r.effective).toBe("server");
    expect(r.guard).toMatchObject({ blockers: [], ga4Config: { present: true, enabled: true, measurementIdValid: true, apiSecretPresent: true } });
    expect(JSON.stringify(r.guard)).not.toContain("secret\":\"");
    expect(readClientTrackingFlags({})).toMatchObject({ ga4BrowserPurchase: false, ga4PurchaseMode: "server" });
    info.mockRestore();
  });

  it("a failing guard query never lets server mode through", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const base = readyDb(true);
    const db = {
      execute: vi.fn(async (q: unknown) => {
        if (queryText(q).includes("payment_method <> 'cod'")) throw new Error("boom");
        return base.execute(q);
      }),
    };
    const r = await initGa4PurchaseOwner(db as never, { GA4_PURCHASE_OWNER: "server" });
    expect(r.effective).toBe("shadow");
    expect(r.guard?.blockers).toContain("unpaid_online_check_failed");
    err.mockRestore();
    info.mockRestore();
  });

  it("browser mode: readiness at boot (+ the consent-policy log line); no outbox row ever; context only once 0075 is confirmed", async () => {
    const db = readyDb(false);
    expect((await initGa4PurchaseOwner(db as never, {})).effective).toBe("browser");
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(ga4PurchaseStorageReady()).toBe(false);
    const tx = { transaction: vi.fn() };
    expect(await enqueueGa4PurchaseInTx(tx as never, { orderId: "x", source: "order_create", eligibleAt: new Date() })).toBe("skipped_browser_mode");
    expect(await captureGa4PurchaseContextInTx(tx as never, { orderId: "x", cookies: {}, measurementId: null })).toEqual({
      status: "skipped_not_ready",
      browserToken: null,
    });
    expect(tx.transaction).not.toHaveBeenCalled();
    // With 0075 in place, browser mode keeps the context (ids + token hash) but still enqueues nothing.
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await initGa4PurchaseOwner(readyDb(true) as never, {});
    info.mockRestore();
    expect(ga4PurchaseStorageReady()).toBe(true);
    expect(effectiveGa4PurchaseOwner()).toBe("browser");
    expect(await enqueueGa4PurchaseInTx(tx as never, { orderId: "x", source: "order_create", eligibleAt: new Date() })).toBe("skipped_browser_mode");
    expect(tx.transaction).not.toHaveBeenCalled();
    const fetchImpl = vi.fn();
    expect(await runGa4PurchaseTick({ db: {} as never, fetchImpl, owner: () => "browser" })).toMatchObject({ skipped: "browser_mode" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("an enqueue failure is contained: the caller's transaction is not failed", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const tx = { transaction: vi.fn(async () => { throw new Error("relation does not exist"); }) };
    expect(await enqueueGa4PurchaseInTx(tx as never, { orderId: "o1", source: "order_create", eligibleAt: new Date() }, "server")).toBe("error");
    expect(await captureGa4PurchaseContextInTx(tx as never, { orderId: "o1", cookies: {}, measurementId: null }, "server")).toEqual({
      status: "error",
      browserToken: null,
    });
    // fixed message, no data
    expect(err.mock.calls.flat().join(" ")).not.toContain("relation does not exist");
    err.mockRestore();
  });

  it("the legacy every-event GA4 mirror stays off and is not reused", () => {
    expect(readGa4MpMode({})).toBe("off");
    expect(shouldServerSendToGa4("off")).toBe(false);
    expect(readGa4PurchaseOwner({ GA4_MP_MODE: "legacy_all" })).toBe("browser");
  });
});
