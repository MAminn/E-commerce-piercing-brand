// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectGa4Identity as collectRaw, readGa4IdentityEnv, readGa4IdentityForCheckout, GA4_IDENTITY_TIMEOUT_MS, type Ga4IdentityEnv } from "../ga4-identity";

// Test doubles for gtag have narrower signatures than gtag's variadic one.
const collectGa4Identity = (env: Omit<Ga4IdentityEnv, "gtag"> & { gtag: unknown }, timeoutMs?: number) =>
  collectRaw(env as Ga4IdentityEnv, timeoutMs);
import {
  DECISION_BUDGET_MS,
  runGa4PurchaseGate,
  timeoutMaySend,
  type Ga4PurchaseGateDeps,
  type GateDecision,
} from "../ga4-purchase-gate";
import {
  clearGa4PurchaseToken,
  GA4_TOKEN_TTL_MS,
  purgeExpiredGa4PurchaseTokens,
  readGa4PurchaseToken,
  readGa4PurchaseTokenRecord,
  saveGa4PurchaseToken,
  type Ga4PurchaseTokenRecord,
} from "../ga4-purchase-token";

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  document.head.innerHTML = "";
  for (const k of ["gtag", "google_tag_manager"]) delete (window as unknown as Record<string, unknown>)[k];
});

// ─── Checkout identity read ────────────────────────────────────────────────
describe("collectGa4Identity — checkout never waits on analytics for more than one ~300 ms budget", () => {
  const answering = (client: unknown, session: unknown, delayMs = 0) =>
    vi.fn((_cmd: string, _id: string, field: string, cb: (v: unknown) => void) => {
      const v = field === "client_id" ? client : session;
      if (delayMs) setTimeout(() => cb(v), delayMs);
      else cb(v);
    });

  it("gtag answers: both ids, validated", async () => {
    const r = await collectGa4Identity({ gtag: answering("123.456", 1731585600), gtagLoaded: true, measurementId: "G-AAAA1111", continuityClientId: "9.9" });
    expect(r).toEqual({ gtagClientId: "123.456", gtagSessionId: "1731585600", continuityClientId: "9.9" });
  });

  it("gtag missing → immediate, continuity only", async () => {
    const t0 = performance.now();
    const r = await collectGa4Identity({ gtag: null, gtagLoaded: false, measurementId: "G-AAAA1111", continuityClientId: "9.9" });
    expect(performance.now() - t0).toBeLessThan(20);
    expect(r).toEqual({ continuityClientId: "9.9" });
  });

  it("gtag.js blocked (only the inline stub exists, gtag.js never loaded) → immediate, no wait", async () => {
    const stub = vi.fn();
    const t0 = performance.now();
    const r = await collectGa4Identity({ gtag: stub, gtagLoaded: false, measurementId: "G-AAAA1111", continuityClientId: null });
    expect(performance.now() - t0).toBeLessThan(20);
    expect(stub).not.toHaveBeenCalled();
    expect(r).toEqual({});
  });

  it("gtag loaded but unresponsive → resolves at the single deadline (≈300 ms), not 2 × 300 ms", async () => {
    vi.useFakeTimers();
    const silent = vi.fn(); // never calls back
    const p = collectGa4Identity({ gtag: silent, gtagLoaded: true, measurementId: "G-AAAA1111", continuityClientId: "9.9" });
    let resolved = false;
    void p.then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(GA4_IDENTITY_TIMEOUT_MS - 1);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolved).toBe(true);
    expect(silent).toHaveBeenCalledTimes(2); // both reads issued at once, in parallel
    expect(await p).toEqual({ continuityClientId: "9.9" });
  });

  it("slow gtag: an answer after the deadline is ignored; one before it is kept (shared deadline)", async () => {
    vi.useFakeTimers();
    const gtag = vi.fn((_c: string, _i: string, field: string, cb: (v: unknown) => void) => {
      setTimeout(() => cb(field === "client_id" ? "123.456" : "1731585600"), field === "client_id" ? 100 : 500);
    });
    const p = collectGa4Identity({ gtag, gtagLoaded: true, measurementId: "G-AAAA1111", continuityClientId: null });
    await vi.advanceTimersByTimeAsync(GA4_IDENTITY_TIMEOUT_MS);
    expect(await p).toEqual({ gtagClientId: "123.456" });
    await vi.advanceTimersByTimeAsync(1000); // the late session answer changes nothing
    expect(await p).toEqual({ gtagClientId: "123.456" });
  });

  it("gtag throwing → immediate, never rejects", async () => {
    const boom = vi.fn(() => {
      throw new Error("gtag exploded");
    });
    await expect(collectGa4Identity({ gtag: boom, gtagLoaded: true, measurementId: "G-AAAA1111", continuityClientId: null })).resolves.toEqual({});
  });

  it("malformed values from gtag / storage are dropped, never repaired", async () => {
    const r = await collectGa4Identity({ gtag: answering("GA1.1.123.456", "abc"), gtagLoaded: true, measurementId: "G-AAAA1111", continuityClientId: "x.y" });
    expect(r).toEqual({});
  });

  it("reads the real page: measurement id from the SSR tag, perce_ga_cid, gtag.js loaded state", async () => {
    const s = document.createElement("script");
    s.setAttribute("data-pixel-platform", "google_ga4");
    s.setAttribute("data-pixel-id", "G-REAL1234");
    document.head.appendChild(s);
    localStorage.setItem("perce_ga_cid", "555.666");
    (window as unknown as Record<string, unknown>).gtag = answering("777.888", "1731585600");
    (window as unknown as Record<string, unknown>).google_tag_manager = {};
    expect(readGa4IdentityEnv()).toMatchObject({ measurementId: "G-REAL1234", continuityClientId: "555.666", gtagLoaded: true });
    expect(await readGa4IdentityForCheckout()).toEqual({ gtagClientId: "777.888", gtagSessionId: "1731585600", continuityClientId: "555.666" });
  });

  it("no GA4 tag, no gtag, storage throwing: resolves {} at once — checkout proceeds without identifiers", async () => {
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const t0 = performance.now();
    expect(await readGa4IdentityForCheckout()).toEqual({});
    expect(performance.now() - t0).toBeLessThan(20);
    spy.mockRestore();
  });
});

// ─── Token storage (D7) ────────────────────────────────────────────────────
describe("ga4 purchase token storage", () => {
  const T = "B".repeat(32);
  const stores = () => ({ local: localStorage, session: sessionStorage });
  it("saved with its creation hint to session + local storage, read back, cleared; malformed tokens are never stored", () => {
    saveGa4PurchaseToken(stores(), "o1", T, { mode: "shadow", cod: true }, 1000);
    expect(readGa4PurchaseTokenRecord({ local: localStorage, session: null }, "o1")).toEqual({ token: T, mode: "shadow", cod: true, savedAt: 1000 });
    expect(readGa4PurchaseToken({ local: null, session: sessionStorage }, "o1")).toBe(T);
    clearGa4PurchaseToken(stores(), "o1");
    expect(readGa4PurchaseToken(stores(), "o1")).toBeNull();
    saveGa4PurchaseToken(stores(), "o2", "short");
    saveGa4PurchaseToken(stores(), "o3", null);
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });
  it("storage unavailable: the record survives in memory for the client-side navigation to the confirmation page", () => {
    const broken = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); }, removeItem: () => {} };
    saveGa4PurchaseToken({ local: broken, session: broken }, "o-mem", T, { mode: "server", cod: true });
    expect(readGa4PurchaseTokenRecord({ local: broken, session: broken }, "o-mem")).toMatchObject({ token: T, mode: "server" });
    clearGa4PurchaseToken({ local: broken, session: broken }, "o-mem");
    expect(readGa4PurchaseTokenRecord({ local: broken, session: broken }, "o-mem")).toBeNull();
  });
  it("TTL purge removes only expired / unreadable records; a payment-gateway return inside the TTL keeps its token", () => {
    const day = 24 * 3600 * 1000;
    saveGa4PurchaseToken(stores(), "fresh", T, { mode: "server", cod: false }, 100 * day);
    saveGa4PurchaseToken(stores(), "old", "C".repeat(32), { mode: "shadow", cod: true }, 100 * day - (GA4_TOKEN_TTL_MS + 1));
    localStorage.setItem("ga4_purchase_token:garbage", "{not json");
    localStorage.setItem("unrelated", "keep");
    purgeExpiredGa4PurchaseTokens(stores(), 100 * day);
    expect(readGa4PurchaseToken(stores(), "fresh")).toBe(T);
    expect(localStorage.getItem("ga4_purchase_token:old")).toBeNull();
    expect(localStorage.getItem("ga4_purchase_token:garbage")).toBeNull();
    expect(localStorage.getItem("unrelated")).toBe("keep");
  });
});

// ─── Gate (D1 latency / timeout rule, D7 cleanup) ──────────────────────────
describe("runGa4PurchaseGate", () => {
  const ORDER = "o-1";
  const CLAIM = "11111111-2222-4333-8444-555555555555";
  const TOKEN = "C".repeat(32);
  const record = (over: Partial<Ga4PurchaseTokenRecord> = {}): Ga4PurchaseTokenRecord => ({ token: TOKEN, mode: "server", cod: true, savedAt: 0, ...over });
  const deps = (over: Partial<Ga4PurchaseGateDeps> = {}): Ga4PurchaseGateDeps => ({
    pageMode: "server",
    readRecord: () => record(),
    clearToken: vi.fn(),
    decide: vi.fn(async (): Promise<GateDecision> => ({ send: true, mode: "enforced", reason: "claimed", claimId: CLAIM })),
    ack: vi.fn(async () => ({})),
    observe: vi.fn(async () => ({})),
    newAttemptId: () => "attempt-1",
    now: () => 1000,
    decisionBudgetMs: 40,
    serverPageTryMs: 40,
    ...over,
  });
  const telemetry = (d: Ga4PurchaseGateDeps) =>
    (d.observe as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).filter((i: { phase: string }) => i.phase === "decision");
  const hang = () => new Promise<GateDecision>(() => {});

  it("browser / shadow page: ONE decision request within the 1.5 s budget (production default)", async () => {
    expect(DECISION_BUDGET_MS).toBe(1500);
    for (const pageMode of ["browser", "shadow"] as const) {
      const decide = vi.fn(hang);
      const d = deps({ pageMode, decide, readRecord: () => record({ mode: "server" }) });
      await runGa4PurchaseGate(ORDER, vi.fn(), d);
      expect(decide).toHaveBeenCalledTimes(1);
    }
  });

  it("D1: a timeout NEVER sends on the page's (possibly stale) mode — only when the creation hint proves no server ownership", async () => {
    const cases: Array<[Partial<Ga4PurchaseTokenRecord>, boolean]> = [
      [{ mode: "browser", cod: true }, true], // no server row can exist
      [{ mode: "shadow", cod: true }, true], // shadow rows are never sent by the server
      [{ mode: "server", cod: true }, false], // server-owned or fallback: never on a timeout
      [{ mode: "shadow", cod: false }, false], // online: owner decided at `paid`, possibly by a server instance
      [{ mode: "browser", cod: false }, false],
      [{ mode: null, cod: true }, false], // no hint
    ];
    for (const pageMode of ["browser", "shadow", "server"] as const) {
      for (const [rec, expected] of cases) {
        const send = vi.fn();
        const d = deps({ pageMode, decide: vi.fn(hang), readRecord: () => record(rec) });
        const out = await runGa4PurchaseGate(ORDER, send, d);
        expect(send.mock.calls.length, `${pageMode} ${JSON.stringify(rec)}`).toBe(expected ? 1 : 0);
        expect(out.sent).toBe(expected);
        expect(telemetry(d)[0]).toMatchObject({ outcome: "timeout", action: expected ? "sent" : "suppressed" });
        expect(d.clearToken).toHaveBeenCalledWith(ORDER);
      }
    }
  });

  it("a failed (not timed-out) request is reported as `error` and follows the same rule", async () => {
    const d = deps({ pageMode: "shadow", decide: vi.fn(async () => { throw new Error("502"); }), readRecord: () => record({ mode: "shadow", cod: false }) });
    const send = vi.fn();
    expect(await runGa4PurchaseGate(ORDER, send, d)).toMatchObject({ sent: false, reason: "decision_error_server_possible" });
    expect(telemetry(d)[0]).toMatchObject({ outcome: "error", action: "suppressed" });
  });

  it("server page: a timed-out decision is retried ONCE with the SAME attempt id (lost answers are re-granted, not double-claimed)", async () => {
    const decide = vi
      .fn<Ga4PurchaseGateDeps["decide"]>()
      .mockImplementationOnce(hang)
      .mockResolvedValueOnce({ send: true, mode: "enforced", reason: "claim_retry", claimId: CLAIM });
    const send = vi.fn();
    const out = await runGa4PurchaseGate(ORDER, send, deps({ decide }));
    expect(out).toMatchObject({ sent: true, via: "enforced" });
    expect(decide.mock.calls.map((c) => c[0].attemptId)).toEqual(["attempt-1", "attempt-1"]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("telemetry: answered decisions report outcome, action and the measured round trip — never awaited", async () => {
    let t = 1000;
    const observe = vi.fn(() => new Promise(() => {})); // never answers
    const d = deps({ now: () => t, observe, decide: vi.fn(async () => { t += 85; return { send: false, mode: "none" as const, reason: "server_owned" }; }) });
    expect(await runGa4PurchaseGate(ORDER, vi.fn(), d)).toMatchObject({ sent: false, reason: "server_owned" });
    expect(telemetry(d)[0]).toEqual({ orderId: ORDER, token: TOKEN, phase: "decision", elapsedMs: 85, outcome: "answered_deny", action: "suppressed" });
  });

  it("crash after the claim but before gtag: the purchase is lost, never acknowledged and never retried", async () => {
    const d = deps();
    const send = vi.fn(() => {
      throw new Error("tab died");
    });
    await expect(runGa4PurchaseGate(ORDER, send, d)).rejects.toThrow("tab died");
    expect(d.decide).toHaveBeenCalledTimes(1);
    expect(d.ack).not.toHaveBeenCalled();
  });

  it("event_callback never fires (gtag.js gone): no acknowledgement → claimed-not-dispatched; the token stays for the TTL purge", async () => {
    const d = deps();
    const send = vi.fn();
    expect(await runGa4PurchaseGate(ORDER, send, d)).toEqual({ sent: true, via: "enforced", reason: "claimed" });
    expect(send.mock.calls[0]![0]).toBeTypeOf("function");
    expect(d.ack).not.toHaveBeenCalled();
    expect(d.clearToken).not.toHaveBeenCalled();
  });

  it("acknowledgement carries the claim and the measured delay, once; then the token is removed (D7)", async () => {
    let t = 1000;
    const d = deps({ now: () => t });
    let cb: (() => void) | undefined;
    await runGa4PurchaseGate(ORDER, (onDispatched) => {
      cb = onDispatched;
    }, d);
    t = 1250;
    cb!();
    cb!();
    await new Promise((r) => setTimeout(r, 0));
    expect(d.ack).toHaveBeenCalledTimes(1);
    expect(d.ack).toHaveBeenCalledWith({ orderId: ORDER, token: TOKEN, claimId: CLAIM, elapsedMs: 250 });
    expect(d.clearToken).toHaveBeenCalledWith(ORDER);
  });

  it("refusal → nothing sent, token cleared; malformed enforced answer → nothing sent", async () => {
    const d = deps({ decide: vi.fn(async () => ({ send: false, mode: "none" as const, reason: "already_claimed" })) });
    const send = vi.fn();
    expect(await runGa4PurchaseGate(ORDER, send, d)).toEqual({ sent: false, via: "none", reason: "already_claimed" });
    expect(send).not.toHaveBeenCalled();
    expect(d.clearToken).toHaveBeenCalledWith(ORDER);
    const bad = deps({ decide: vi.fn(async () => ({ send: true, mode: "enforced" as const, reason: "claimed" })) });
    expect(await runGa4PurchaseGate(ORDER, send, bad)).toMatchObject({ sent: false, reason: "malformed_claim" });
    expect(send).not.toHaveBeenCalled();
  });

  it("shadow observe: gtag first, observations after, nothing awaited; the obsolete stored token is removed (D7)", async () => {
    const order: string[] = [];
    const d = deps({
      pageMode: "shadow",
      decide: vi.fn(async () => ({ send: true, mode: "observe" as const, reason: "shadow_observe" })),
      observe: vi.fn((i: { phase: string }) => {
        order.push(`observe:${i.phase}`);
        throw new Error("sync failure");
      }),
    });
    let cb: (() => void) | undefined;
    const out = await runGa4PurchaseGate(ORDER, (onDispatched) => {
      order.push("gtag");
      cb = onDispatched;
    }, d);
    expect(out).toEqual({ sent: true, via: "observe", reason: "shadow_observe" });
    expect(order).toEqual(["gtag", "observe:claim", "observe:decision"]);
    expect(d.clearToken).toHaveBeenCalledWith(ORDER);
    cb!(); // the dispatch observation still has its token (closure)
    expect(order).toContain("observe:dispatch");
  });

  it("no token at all: a server-rendered page sends nothing; any other page sends as before", async () => {
    const s1 = vi.fn();
    expect(await runGa4PurchaseGate(ORDER, s1, deps({ readRecord: () => null }))).toMatchObject({ sent: false, reason: "no_token" });
    expect(s1).not.toHaveBeenCalled();
    const s2 = vi.fn();
    expect(await runGa4PurchaseGate(ORDER, s2, deps({ pageMode: "shadow", readRecord: () => null }))).toMatchObject({ sent: true, via: "fallback_no_token" });
    expect(s2).toHaveBeenCalledTimes(1);
  });

  it("timeoutMaySend is exactly: COD recorded in browser or shadow mode", () => {
    expect(timeoutMaySend({ mode: "browser", cod: true })).toBe(true);
    expect(timeoutMaySend({ mode: "shadow", cod: true })).toBe(true);
    expect(timeoutMaySend({ mode: "server", cod: true })).toBe(false);
    expect(timeoutMaySend({ mode: "shadow", cod: false })).toBe(false);
    expect(timeoutMaySend({ mode: null, cod: null })).toBe(false);
  });
});
