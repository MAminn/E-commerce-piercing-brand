import { describe, expect, it, vi } from "vitest";
import { decidePurchaseOwner, initialOutboxStatus, purchaseConsentAllows } from "../ownership";
import { buildPurchaseBody } from "../payload";
import {
  normalizeClientId,
  normalizeSessionId,
  resolveGa4Identity,
} from "../identifiers";
import { browserTokenMatches, createBrowserToken, hashBrowserToken, BROWSER_TOKEN_PATTERN } from "../browser-token";
import {
  FixedWindowLimiter,
  GA4_BROWSER_IP_LIMIT,
  GA4_BROWSER_ORDER_LIMIT,
  GA4_BROWSER_UNAUTHORIZED_IP_LIMIT,
  ga4BrowserIpLimited,
  ga4BrowserOrderLimited,
  ga4BrowserUnauthorizedLimited,
  resetGa4BrowserLimiters,
} from "../rate-limit";
import {
  GA4_CONSENT_MECHANISM_AVAILABLE,
  ga4PurchaseModeForPages,
  ga4ServerModeBlockers,
  noteGa4ServerReadiness,
  purchaseModeNow,
  resetGa4ServerReadiness,
  setEffectiveGa4PurchaseOwner,
} from "#root/shared/config/ga4-purchase-owner";
import { isPlacedPurchase, planBrowserDecision, type OutboxRowInput } from "../browser-claim";

const NO_POLICY = { consentRequired: false, consentCategory: null };
const ANALYTICS = { consentRequired: true, consentCategory: "analytics" };
const MARKETING = { consentRequired: true, consentCategory: "marketing" };

// ─── Consent policy (one policy, both paths) ────────────────────────────────
describe("purchaseConsentAllows — the one consent policy", () => {
  it("not required: granted, denied and unknown are all allowed (existing unknown-consent policy kept)", () => {
    expect(purchaseConsentAllows(NO_POLICY, { consentAnalytics: true, consentMarketing: true })).toBe(true);
    expect(purchaseConsentAllows(NO_POLICY, { consentAnalytics: false, consentMarketing: false })).toBe(true);
    expect(purchaseConsentAllows(NO_POLICY, { consentAnalytics: null, consentMarketing: null })).toBe(true);
    expect(purchaseConsentAllows(NO_POLICY, null)).toBe(true);
  });

  it("required: only an explicit grant of the configured category; denied and unknown are not granted", () => {
    expect(purchaseConsentAllows(ANALYTICS, { consentAnalytics: true, consentMarketing: false })).toBe(true);
    expect(purchaseConsentAllows(ANALYTICS, { consentAnalytics: false, consentMarketing: true })).toBe(false);
    expect(purchaseConsentAllows(ANALYTICS, { consentAnalytics: null, consentMarketing: null })).toBe(false);
    expect(purchaseConsentAllows(ANALYTICS, null)).toBe(false);
    expect(purchaseConsentAllows(MARKETING, { consentAnalytics: true, consentMarketing: false })).toBe(false);
    expect(purchaseConsentAllows(MARKETING, { consentAnalytics: false, consentMarketing: true })).toBe(true);
  });

  it("the server payload builder applies exactly the same policy", () => {
    const body = (consentPolicy: typeof ANALYTICS, consentAnalytics: boolean | null) =>
      buildPurchaseBody({
        order: { id: "o", total: "10" },
        lines: [],
        context: { gaClientId: "1.2", gaSessionId: null, consentAnalytics, consentMarketing: null },
        consentPolicy,
        eligibleAt: new Date(),
      }).kind;
    for (const [policy, value] of [
      [ANALYTICS, true],
      [ANALYTICS, false],
      [ANALYTICS, null],
      [NO_POLICY, null],
    ] as const) {
      const allowed = purchaseConsentAllows(policy, { consentAnalytics: value, consentMarketing: null });
      expect(body(policy as typeof ANALYTICS, value)).toBe(allowed ? "ok" : "held");
    }
  });
});

// ─── Owner decision ─────────────────────────────────────────────────────────
describe("decidePurchaseOwner", () => {
  const ctx = (gaClientId: string | null, consentAnalytics: boolean | null = null) => ({ gaClientId, consentAnalytics, consentMarketing: null });

  it("valid client id → server", () => {
    expect(decidePurchaseOwner({ context: ctx("1.2"), consentPolicy: NO_POLICY })).toEqual({ owner: "server", reason: "valid_client_id" });
  });
  it("no client id → browser_fallback (not held forever)", () => {
    expect(decidePurchaseOwner({ context: ctx(null), consentPolicy: NO_POLICY })).toEqual({ owner: "browser_fallback", reason: "missing_client_id" });
  });
  it("no context row at all → browser_fallback / missing_context", () => {
    expect(decidePurchaseOwner({ context: null, consentPolicy: NO_POLICY })).toEqual({ owner: "browser_fallback", reason: "missing_context" });
  });
  it("consent required and not granted → consent_held, whatever the identifiers — never handed to the browser", () => {
    expect(decidePurchaseOwner({ context: ctx("1.2", false), consentPolicy: ANALYTICS })).toEqual({ owner: "server", reason: "consent_held" });
    expect(decidePurchaseOwner({ context: ctx(null, null), consentPolicy: ANALYTICS })).toEqual({ owner: "server", reason: "consent_held" });
    expect(decidePurchaseOwner({ context: null, consentPolicy: ANALYTICS })).toEqual({ owner: "server", reason: "consent_held" });
    expect(decidePurchaseOwner({ context: ctx(null, true), consentPolicy: ANALYTICS })).toEqual({ owner: "browser_fallback", reason: "missing_client_id" });
  });
  it("initial status: shadow is always `shadow` (prospective); server → pending / browser_fallback / held", () => {
    expect(initialOutboxStatus("shadow", { owner: "server", reason: "valid_client_id" })).toBe("shadow");
    expect(initialOutboxStatus("shadow", { owner: "browser_fallback", reason: "missing_client_id" })).toBe("shadow");
    expect(initialOutboxStatus("shadow", { owner: "server", reason: "consent_held" })).toBe("shadow");
    expect(initialOutboxStatus("server", { owner: "server", reason: "valid_client_id" })).toBe("pending");
    expect(initialOutboxStatus("server", { owner: "browser_fallback", reason: "missing_context" })).toBe("browser_fallback");
    expect(initialOutboxStatus("server", { owner: "server", reason: "consent_held" })).toBe("held");
  });
});

// ─── Client / session identity ──────────────────────────────────────────────
describe("resolveGa4Identity — source priority and validation", () => {
  const MID = "G-ABC1234";
  const GA = "GA1.1.1111111111.1730000000";
  const GA_S = "GS2.1.s1731585600$o4$g1$t1731585700$j60$l0$h0";

  it("priority 1: the _ga cookie wins over gtag and the continuity copy", () => {
    const r = resolveGa4Identity({ _ga: GA }, MID, { gtagClientId: "222.333", continuityClientId: "444.555" });
    expect(r).toMatchObject({ clientId: "1111111111.1730000000", clientIdSource: "ga_cookie" });
  });
  it("priority 2: gtag's client id when there is no valid _ga cookie", () => {
    expect(resolveGa4Identity({ _ga: "garbage" }, MID, { gtagClientId: "222.333", continuityClientId: "444.555" })).toMatchObject({
      clientId: "222.333",
      clientIdSource: "gtag",
    });
  });
  it("priority 3: the perce_ga_cid continuity copy", () => {
    expect(resolveGa4Identity({}, MID, { continuityClientId: "444.555" })).toMatchObject({ clientId: "444.555", clientIdSource: "continuity" });
  });
  it("missing or malformed everywhere → all NULL; nothing is ever fabricated", () => {
    for (const browser of [null, undefined, {}, { gtagClientId: "abc", continuityClientId: "1.2.3", gtagSessionId: "x" }, { gtagClientId: "12" }]) {
      expect(resolveGa4Identity({ _ga: "GA1.1.x.y" }, MID, browser as never)).toEqual({
        clientId: null,
        sessionId: null,
        sessionNumber: null,
        clientIdSource: null,
        sessionIdSource: null,
      });
    }
  });
  it("Google's formats: client id = <digits>.<digits>; session id = digits; numbers from gtag accepted; padding/garbage rejected", () => {
    expect(normalizeClientId("123.456")).toBe("123.456");
    expect(normalizeClientId(" 123.456 ")).toBe("123.456");
    expect(normalizeClientId("123.456.7")).toBeNull();
    expect(normalizeClientId("GA1.1.123.456")).toBeNull();
    expect(normalizeClientId("123.")).toBeNull();
    expect(normalizeClientId(`${"9".repeat(21)}.1`)).toBeNull();
    expect(normalizeClientId({})).toBeNull();
    expect(normalizeSessionId(1731585600)).toBe("1731585600");
    expect(normalizeSessionId("1731585600")).toBe("1731585600");
    expect(normalizeSessionId("17315856.00")).toBeNull();
    expect(normalizeSessionId("-1")).toBeNull();
  });
  it("session from _ga_<id> only with the _ga client id (GS1 and GS2 formats)", () => {
    expect(resolveGa4Identity({ _ga: GA, _ga_ABC1234: GA_S }, MID, null)).toMatchObject({
      sessionId: "1731585600",
      sessionNumber: 4,
      sessionIdSource: "ga_session_cookie",
    });
    expect(resolveGa4Identity({ _ga: GA, _ga_ABC1234: "GS1.1.1731585601.7.1.1731585700.0.0.0" }, MID, null)).toMatchObject({
      sessionId: "1731585601",
      sessionNumber: 7,
    });
    // a session cookie without its _ga client is never paired with another source's client
    expect(resolveGa4Identity({ _ga_ABC1234: GA_S }, MID, { continuityClientId: "444.555" })).toMatchObject({
      clientIdSource: "continuity",
      sessionId: null,
      sessionIdSource: null,
    });
  });
  it("session from gtag only when gtag's client id is the chosen client id", () => {
    expect(resolveGa4Identity({}, MID, { gtagClientId: "222.333", gtagSessionId: "1731585999" })).toMatchObject({
      clientIdSource: "gtag",
      sessionId: "1731585999",
      sessionIdSource: "gtag",
    });
    // _ga cookie client, no session cookie, gtag reports the SAME client → its session is kept
    expect(resolveGa4Identity({ _ga: GA }, MID, { gtagClientId: "1111111111.1730000000", gtagSessionId: "1731585999" })).toMatchObject({
      clientIdSource: "ga_cookie",
      sessionIdSource: "gtag",
    });
    // gtag reports a DIFFERENT client → its session is not attached to the cookie client
    expect(resolveGa4Identity({ _ga: GA }, MID, { gtagClientId: "222.333", gtagSessionId: "1731585999" })).toMatchObject({
      clientIdSource: "ga_cookie",
      sessionId: null,
    });
    // continuity client + a gtag session of an unrelated gtag client → no session
    expect(resolveGa4Identity({}, MID, { continuityClientId: "444.555", gtagSessionId: "1731585999" })).toMatchObject({
      clientIdSource: "continuity",
      sessionId: null,
    });
  });
  it("missing session id: client kept, session NULL (sent without session_id later)", () => {
    expect(resolveGa4Identity({ _ga: GA }, MID, null)).toMatchObject({ clientId: "1111111111.1730000000", sessionId: null, sessionIdSource: null });
    expect(resolveGa4Identity({ _ga: GA, _ga_ABC1234: GA_S }, null, null)).toMatchObject({ sessionId: null });
  });
});

// ─── Browser token ──────────────────────────────────────────────────────────
describe("browser capability token", () => {
  it("32 base64url chars; only its SHA-256 is stored; constant-shape verification", () => {
    const { token, hash } = createBrowserToken();
    expect(token).toMatch(BROWSER_TOKEN_PATTERN);
    expect(hash).toBe(hashBrowserToken(token));
    expect(hash).not.toContain(token);
    expect(browserTokenMatches(token, hash)).toBe(true);
    expect(browserTokenMatches(createBrowserToken().token, hash)).toBe(false);
    expect(browserTokenMatches("", hash)).toBe(false);
    expect(browserTokenMatches(null, hash)).toBe(false);
    expect(browserTokenMatches(token, null)).toBe(false);
    expect(browserTokenMatches(`${token}x`, hash)).toBe(false);
    expect(browserTokenMatches(token, "abc")).toBe(false);
  });
  it("tokens are unique", () => {
    const seen = new Set(Array.from({ length: 200 }, () => createBrowserToken().token));
    expect(seen.size).toBe(200);
  });
});

// ─── Rate limiting ──────────────────────────────────────────────────────────
describe("rate limiting", () => {
  it("fixed window: max calls pass, the next is refused, a new window resets", () => {
    const l = new FixedWindowLimiter(3, 1000);
    expect([l.limited("k", 0), l.limited("k", 1), l.limited("k", 2), l.limited("k", 3)]).toEqual([false, false, false, true]);
    expect(l.limited("other", 3)).toBe(false);
    expect(l.limited("k", 1000)).toBe(false);
  });
  it("bounded memory: a flood of distinct keys never grows past the cap", () => {
    const l = new FixedWindowLimiter(1, 60_000, 100);
    for (let i = 0; i < 1000; i++) l.limited(`k${i}`, 0);
    expect((l as unknown as { hits: Map<string, unknown> }).hits.size).toBeLessThanOrEqual(100);
  });
  it("three independent windows (D6): every call per IP, unauthorised calls per IP, AUTHORISED calls per order", () => {
    resetGa4BrowserLimiters();
    expect(GA4_BROWSER_IP_LIMIT.max).toBe(120);
    expect(GA4_BROWSER_UNAUTHORIZED_IP_LIMIT.max).toBe(30);
    expect(GA4_BROWSER_ORDER_LIMIT.max).toBe(12);
    const order = "00000000-0000-4000-8000-000000000001";
    const byOrder = Array.from({ length: 13 }, () => ga4BrowserOrderLimited(order, 0));
    expect(byOrder.slice(0, 12).every((r) => r === false)).toBe(true);
    expect(byOrder[12]).toBe(true);
    const unauth = Array.from({ length: 31 }, () => ga4BrowserUnauthorizedLimited("10.9.9.9", 0));
    expect(unauth.slice(0, 30).every((r) => r === false)).toBe(true);
    expect(unauth[30]).toBe(true);
    // the unauthorised window is separate from the per-IP window of all calls
    expect(ga4BrowserIpLimited("10.9.9.9", 0)).toBe(false);
    const all = Array.from({ length: 120 }, () => ga4BrowserIpLimited("10.8.8.8", 0));
    expect(all.every((r) => r === false)).toBe(true);
    expect(ga4BrowserIpLimited("10.8.8.8", 0)).toBe(true);
    resetGa4BrowserLimiters();
  });
});

// ─── Decision matrix (pure) ─────────────────────────────────────────────────
describe("planBrowserDecision — per-order decision in every mode", () => {
  const COD = { paymentMethod: "cod", paymentStatus: "not_required", status: "pending" };
  const ATTEMPT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const row = (over: Partial<OutboxRowInput>): OutboxRowInput => ({
    mode: "server",
    status: "pending",
    purchaseOwner: "server",
    ownerReason: "valid_client_id",
    ambiguousAttempts: 0,
    browserClaimId: null,
    browserDispatchedAt: null,
    observedClaimAt: null,
    observedDispatchedAt: null,
    ...over,
  });
  const plan = (mode: "browser" | "shadow" | "server", r: OutboxRowInput | null, extra: Record<string, unknown> = {}) =>
    planBrowserDecision({
      mode,
      order: COD,
      row: r,
      consent: { consentAnalytics: null, consentMarketing: null },
      consentPolicy: NO_POLICY,
      attemptId: ATTEMPT,
      ...extra,
    });

  it("only placed purchases: pending / failed online payments and cancelled orders are never sent", () => {
    expect(isPlacedPurchase({ paymentMethod: "paymob", paymentStatus: "pending", status: "pending" })).toBe(false);
    expect(isPlacedPurchase({ paymentMethod: "paymob", paymentStatus: "paid", status: "processing" })).toBe(true);
    expect(isPlacedPurchase({ paymentMethod: "cod", paymentStatus: "not_required", status: "cancelled" })).toBe(false);
    for (const mode of ["browser", "shadow", "server"] as const) {
      expect(plan(mode, null, { order: { paymentMethod: "paymob", paymentStatus: "pending", status: "pending" } })).toEqual({
        action: "deny",
        reason: "not_eligible",
      });
    }
  });

  it("no row (placed in browser mode / enqueue failed): legacy send in every mode; consent applies in server mode", () => {
    for (const mode of ["browser", "shadow", "server"] as const) expect(plan(mode, null)).toEqual({ action: "legacy", reason: "legacy_unmanaged" });
    expect(plan("server", null, { consentPolicy: ANALYTICS })).toEqual({ action: "deny", reason: "consent_held" });
  });

  it("server mode: server-owned → never the browser (pending, held, failed, sending, sent)", () => {
    for (const status of ["pending", "held", "failed"]) expect(plan("server", row({ status }))).toEqual({ action: "deny", reason: "server_owned" });
    expect(plan("server", row({ status: "sending" }))).toEqual({ action: "deny", reason: "server_in_flight" });
    expect(plan("server", row({ status: "sent" }))).toEqual({ action: "deny", reason: "server_sent" });
  });

  it("server mode: browser_fallback → one enforced claim; once claimed, others are refused; the same attempt is re-granted", () => {
    const fb = row({ purchaseOwner: "browser_fallback", ownerReason: "missing_client_id", status: "browser_fallback" });
    expect(plan("server", fb)).toEqual({ action: "claim", kind: "fallback" });
    const claimed = { ...fb, status: "browser_claimed", browserClaimId: ATTEMPT };
    expect(plan("server", claimed)).toEqual({ action: "regrant" });
    expect(plan("server", { ...claimed, browserClaimId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" })).toEqual({ action: "deny", reason: "already_claimed" });
    expect(plan("server", { ...claimed, browserDispatchedAt: new Date() })).toEqual({ action: "deny", reason: "already_claimed" });
  });

  it("consent-held rows are sent by nobody, in every mode", () => {
    const held = row({ status: "held", ownerReason: "consent_held" });
    for (const mode of ["browser", "shadow", "server"] as const) expect(plan(mode, held)).toEqual({ action: "deny", reason: "consent_held" });
    expect(plan("server", row({ mode: "shadow", status: "shadow", ownerReason: "consent_held" }))).toEqual({ action: "deny", reason: "consent_held" });
  });

  it("shadow-era rows: observe in shadow, legacy in browser, ONE enforced claim after activation unless already observed sent", () => {
    const sh = row({ mode: "shadow", status: "shadow" });
    expect(plan("shadow", sh)).toEqual({ action: "observe" });
    expect(plan("shadow", { ...sh, observedClaimAt: new Date() })).toEqual({ action: "observe" }); // observations never consume anything
    expect(plan("browser", sh)).toEqual({ action: "legacy", reason: "legacy_historical" });
    expect(plan("server", sh)).toEqual({ action: "claim", kind: "shadow_era" });
    expect(plan("server", { ...sh, observedClaimAt: new Date() })).toEqual({ action: "deny", reason: "already_sent_in_shadow" });
    expect(plan("server", { ...sh, observedDispatchedAt: new Date() })).toEqual({ action: "deny", reason: "already_sent_in_shadow" });
    // a shadow-era row claimed under server mode is not sent again after a rollback
    expect(plan("browser", { ...sh, browserClaimId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" })).toEqual({ action: "deny", reason: "already_claimed" });
    expect(plan("shadow", { ...sh, browserClaimId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" })).toEqual({ action: "deny", reason: "already_claimed" });
  });

  it("rollback (browser / shadow): server rows that never reached GA4 may be taken over; sent / in-flight / ambiguous never", () => {
    for (const mode of ["browser", "shadow"] as const) {
      expect(plan(mode, row({ status: "sent" }))).toEqual({ action: "deny", reason: "server_sent" });
      expect(plan(mode, row({ status: "sending" }))).toEqual({ action: "deny", reason: "server_in_flight" });
      expect(plan(mode, row({ status: "pending", ambiguousAttempts: 1 }))).toEqual({ action: "deny", reason: "server_ambiguous" });
      expect(plan(mode, row({ status: "failed", ambiguousAttempts: 2 }))).toEqual({ action: "deny", reason: "server_ambiguous" });
      for (const status of ["pending", "failed", "held"]) {
        expect(plan(mode, row({ status }))).toEqual({ action: "claim", kind: "server_row_takeover" });
      }
      // a fallback purchase that could not be claimed (no token) is not a server row to take over
      expect(plan(mode, row({ status: "held", heldReason: "no_browser_token" }))).toEqual({ action: "deny", reason: "already_claimed" });
      expect(plan(mode, row({ purchaseOwner: "browser_fallback", status: "browser_fallback" }))).toEqual({ action: "claim", kind: "fallback" });
      expect(plan(mode, row({ status: "browser_claimed", browserClaimId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }))).toEqual({
        action: "deny",
        reason: "already_claimed",
      });
    }
  });

  it("historical rows (before 0075) are never claimed or replayed", () => {
    expect(plan("server", row({ purchaseOwner: null, status: "pending" }))).toEqual({ action: "deny", reason: "historical_server_row" });
    expect(plan("browser", row({ purchaseOwner: null, status: "pending" }))).toEqual({ action: "deny", reason: "historical_server_row" });
    for (const mode of ["browser", "shadow", "server"] as const) {
      expect(plan(mode, row({ purchaseOwner: null, mode: "shadow", status: "shadow" }))).toEqual({ action: "legacy", reason: "legacy_historical" });
    }
  });
});

// ─── Server-mode readiness (D4 + N1) ────────────────────────────────────────
describe("ga4ServerModeBlockers / purchaseModeNow — server mode only while it can deliver", () => {
  const OK = { enabled: true, measurementId: "G-ABC1234", apiSecretPresent: true, consentRequired: false };

  it("this build has no consent mechanism", () => {
    expect(GA4_CONSENT_MECHANISM_AVAILABLE).toBe(false);
  });

  it("a complete, enabled GA4 row has no blockers → server stays server", () => {
    expect(ga4ServerModeBlockers(OK)).toEqual([]);
    expect(purchaseModeNow(OK, "server")).toBe("server");
  });

  it("missing, disabled, invalid measurement id, missing secret, consent unsatisfiable → each blocks (fail closed)", () => {
    expect(ga4ServerModeBlockers(null)).toEqual(["ga4_config_missing"]);
    expect(ga4ServerModeBlockers(undefined)).toEqual(["ga4_config_missing"]);
    expect(ga4ServerModeBlockers({ ...OK, enabled: false })).toEqual(["ga4_disabled"]);
    for (const id of [null, "", "UA-12345-1", "G-", "G-ab", "AW-123456789", "G-ABC 1234", "1234567890"]) {
      expect(ga4ServerModeBlockers({ ...OK, measurementId: id }), String(id)).toEqual(["ga4_measurement_id_invalid"]);
    }
    expect(ga4ServerModeBlockers({ ...OK, measurementId: " g-abc1234 " })).toEqual([]);
    expect(ga4ServerModeBlockers({ ...OK, apiSecretPresent: false })).toEqual(["ga4_api_secret_missing"]);
    expect(ga4ServerModeBlockers({ ...OK, consentRequired: true })).toEqual(["consent_required_without_consent_mechanism"]);
    expect(ga4ServerModeBlockers({ enabled: false, measurementId: "x", apiSecretPresent: false, consentRequired: true })).toEqual([
      "ga4_disabled",
      "ga4_measurement_id_invalid",
      "ga4_api_secret_missing",
      "consent_required_without_consent_mechanism",
    ]);
    for (const cfg of [null, { ...OK, enabled: false }, { ...OK, apiSecretPresent: false }, { ...OK, measurementId: "bad" }, { ...OK, consentRequired: true }]) {
      expect(purchaseModeNow(cfg, "server")).toBe("shadow");
    }
  });

  it("only server mode is ever changed; shadow and browser are untouched whatever the config", () => {
    for (const cfg of [null, OK, { ...OK, enabled: false }]) {
      expect(purchaseModeNow(cfg, "shadow")).toBe("shadow");
      expect(purchaseModeNow(cfg, "browser")).toBe("browser");
    }
  });

  it("runtime snapshot: page mode is server only after a verification found no blocker; unverified = shadow", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    resetGa4ServerReadiness();
    setEffectiveGa4PurchaseOwner("server");
    expect(ga4PurchaseModeForPages()).toBe("shadow"); // never verified → fail closed
    noteGa4ServerReadiness([]);
    expect(ga4PurchaseModeForPages()).toBe("server");
    noteGa4ServerReadiness(["ga4_api_secret_missing"]);
    expect(ga4PurchaseModeForPages()).toBe("shadow");
    expect(err.mock.calls.flat().join(" ")).toContain("server mode blocked at runtime (ga4_api_secret_missing)");
    noteGa4ServerReadiness(["ga4_api_secret_missing"]); // unchanged → not logged again
    expect(err).toHaveBeenCalledTimes(1);
    noteGa4ServerReadiness([]);
    expect(info.mock.calls.flat().join(" ")).toContain("server mode readiness restored");
    expect(ga4PurchaseModeForPages()).toBe("server");
    setEffectiveGa4PurchaseOwner("shadow");
    noteGa4ServerReadiness(["ga4_disabled"]);
    expect(ga4PurchaseModeForPages()).toBe("shadow");
    setEffectiveGa4PurchaseOwner("browser");
    expect(ga4PurchaseModeForPages()).toBe("browser");
    resetGa4ServerReadiness();
    err.mockRestore();
    info.mockRestore();
  });
});
