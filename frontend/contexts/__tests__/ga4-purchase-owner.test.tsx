// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { useEffect, useRef } from "react";

/**
 * The GA4 purchase across all three modes, through the real chain:
 * readClientTrackingFlags (what SSR passes to the page) → TrackingProvider →
 * adapter registry → real GoogleGA4Adapter (→ the per-order gate) and real
 * MetaPixelAdapter. Only gtag / fbq, fetch and the tRPC endpoints are stubbed.
 *
 *   every mode — gtag sends `purchase` only after the BACKEND allowed it for
 *                this order; the page's mode flag is a fallback hint only
 *   every mode — the Meta pixel Purchase (params + eventID) and the
 *                /api/track beacon that feeds Meta CAPI are identical and
 *                immediate, whatever GA4 decides (and while it decides)
 */
const api = vi.hoisted(() => ({
  decision: vi.fn(),
  ack: vi.fn(),
  observe: vi.fn(),
}));

vi.mock("#root/shared/trpc/client", () => ({
  trpc: {
    pixelTracking: {
      config: {
        listActive: {
          query: async () => ({
            success: true,
            result: [
              { id: "m", platform: "meta", pixelId: "1234567890", enabled: true, enableClientSide: true, enableServerSide: true, consentRequired: false, createdAt: new Date() },
              { id: "g", platform: "google_ga4", pixelId: "G-TEST1234", enabled: true, enableClientSide: true, enableServerSide: false, consentRequired: false, createdAt: new Date() },
            ],
          }),
        },
      },
      customEvents: { listActive: { query: async () => ({ success: true, result: [] }) } },
      ga4Purchase: {
        browserDecision: { mutate: api.decision },
        browserAck: { mutate: api.ack },
        browserObserve: { mutate: api.observe },
      },
    },
  },
}));

import { TrackingProvider, useTracking } from "../TrackingContext";
import { trackPurchaseOnce } from "#root/frontend/tracking/purchase-event";
import { saveGa4PurchaseToken } from "#root/frontend/tracking/ga4-purchase-token";
import { TrackingEventName } from "#root/shared/types/pixel-tracking";
import { readClientTrackingFlags } from "#root/shared/config/tracking-flags";
import {
  noteGa4ServerReadiness,
  resetGa4ServerReadiness,
  setEffectiveGa4PurchaseOwner,
  type Ga4PurchaseOwner,
} from "#root/shared/config/ga4-purchase-owner";

const ORDER = "0f1e2d3c-4b5a-4968-8778-6a5b4c3d2e1f";
const TOKEN = "A".repeat(32);

function ConfirmedOrderThenAddToCart() {
  const { trackEvent } = useTracking();
  const fired = useRef(false);
  useEffect(() => {
    if (fired.current) return;
    fired.current = true;
    trackPurchaseOnce({ orderId: ORDER, total: "913.75", trackEvent, local: localStorage, session: sessionStorage });
    trackEvent(TrackingEventName.PRODUCT_ADDED_TO_CART, {
      ecommerce: { currency: "EGP", value: 150, items: [{ itemId: "p1", itemName: "A", quantity: 1, price: 150 }] },
    });
  }, [trackEvent]);
  return null;
}

let fbq: ReturnType<typeof vi.fn>;
let gtag: ReturnType<typeof vi.fn>;
let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  fbq = vi.fn();
  gtag = vi.fn();
  (window as unknown as { fbq: unknown }).fbq = fbq;
  (window as unknown as { gtag: unknown }).gtag = gtag;
  fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchSpy);
  api.decision.mockReset();
  api.ack.mockReset().mockResolvedValue({ success: true, result: { recorded: true } });
  api.observe.mockReset().mockResolvedValue({ success: true, result: { recorded: true } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setEffectiveGa4PurchaseOwner("browser");
});

const gtagEvents = (name: string) => gtag.mock.calls.filter(([cmd, event]) => cmd === "event" && event === name);
const fbqTracks = (name: string) => fbq.mock.calls.filter(([cmd, event]) => cmd === "track" && event === name);
const decide = (result: Record<string, unknown>) => api.decision.mockResolvedValue({ success: true, result });

function resetPage() {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  gtag.mockClear();
  fbq.mockClear();
}

/** Renders a page as SSR would in `pageMode`; `withToken` = checkout saved the order's token. */
async function runPage(
  pageMode: Ga4PurchaseOwner,
  opts: { withToken?: boolean; hint?: { mode: "browser" | "shadow" | "server"; cod: boolean } } = {},
) {
  if (opts.withToken !== false) saveGa4PurchaseToken({ local: localStorage, session: sessionStorage }, ORDER, TOKEN, opts.hint ?? {});
  setEffectiveGa4PurchaseOwner(pageMode);
  // A server-mode page is rendered by an instance whose GA4 row was verified (N1).
  noteGa4ServerReadiness([]);
  const flags = readClientTrackingFlags({});
  setEffectiveGa4PurchaseOwner("browser");
  resetGa4ServerReadiness();
  render(
    <TrackingProvider ga4BrowserPurchase={flags.ga4BrowserPurchase !== false} ga4PurchaseMode={flags.ga4PurchaseMode}>
      <ConfirmedOrderThenAddToCart />
    </TrackingProvider>,
  );
  await waitFor(() => expect(fbqTracks("Purchase")).toHaveLength(1));
  await waitFor(() => expect(gtagEvents("add_to_cart")).toHaveLength(1));
  await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
  return flags;
}

/** Let the async gate settle. */
const settle = () => new Promise((r) => setTimeout(r, 30));

function expectMetaUnchanged() {
  const [, , params, options] = fbqTracks("Purchase")[0]!;
  expect(params).toMatchObject({ value: 913.75, currency: "EGP", order_id: ORDER });
  expect(options).toEqual({ eventID: `purchase-${ORDER}` });
  const beacon = fetchSpy.mock.calls.map(([, init]) => String((init as RequestInit).body)).join("");
  expect(beacon).toContain(`"eventName":"checkout_completed"`);
  expect(beacon).toContain(`"eventId":"purchase-${ORDER}"`);
}

describe("GA4 purchase: per-order backend decision in every mode", () => {
  it("the page asks the backend with the order's token in browser, shadow AND server mode", async () => {
    for (const mode of ["browser", "shadow", "server"] as const) {
      decide({ send: true, mode: "legacy", reason: "legacy_unmanaged" });
      await runPage(mode);
      await waitFor(() => expect(api.decision).toHaveBeenCalledTimes(1));
      const [input] = api.decision.mock.calls[0]!;
      expect(input).toMatchObject({ orderId: ORDER, token: TOKEN });
      expect(input.attemptId).toMatch(/^[0-9a-f-]{36}$/);
      resetPage();
      api.decision.mockReset();
    }
  });

  it("browser mode, legacy decision: gtag sends purchase once, exactly as before; Meta unchanged", async () => {
    decide({ send: true, mode: "legacy", reason: "legacy_unmanaged" });
    const flags = await runPage("browser");
    expect(flags.ga4PurchaseMode).toBe("browser");
    await waitFor(() => expect(gtagEvents("purchase")).toHaveLength(1));
    expect(gtagEvents("purchase")[0]![2]).toEqual({ currency: "EGP", value: 913.75, transaction_id: ORDER });
    expect(gtagEvents("page_view")).toHaveLength(1);
    expectMetaUnchanged();
  });

  it("shadow mode: purchase sent as before; the observations are fire-and-forget and carry the dispatch callback", async () => {
    decide({ send: true, mode: "observe", reason: "shadow_observe" });
    await runPage("shadow");
    await waitFor(() => expect(gtagEvents("purchase")).toHaveLength(1));
    const params = gtagEvents("purchase")[0]![2] as Record<string, unknown>;
    expect(params).toMatchObject({ currency: "EGP", value: 913.75, transaction_id: ORDER });
    await waitFor(() => expect(api.observe).toHaveBeenCalledWith({ orderId: ORDER, token: TOKEN, phase: "claim" }));
    (params.event_callback as () => void)();
    (params.event_callback as () => void)(); // gtag calling twice is harmless
    await waitFor(() => expect(api.observe.mock.calls.filter(([i]) => i.phase === "dispatch")).toHaveLength(1));
    expect(api.ack).not.toHaveBeenCalled(); // an observation is never an enforced claim
    expectMetaUnchanged();
  });

  it("shadow mode: a failing or hanging observation never blocks or delays the purchase", async () => {
    decide({ send: true, mode: "observe", reason: "shadow_observe" });
    api.observe.mockImplementation(() => new Promise(() => {})); // never answers
    await runPage("shadow");
    await waitFor(() => expect(gtagEvents("purchase")).toHaveLength(1));
    resetPage();
    api.observe.mockReset().mockRejectedValue(new Error("offline"));
    await runPage("shadow");
    await waitFor(() => expect(gtagEvents("purchase")).toHaveLength(1));
  });

  it("server mode, server-owned order: no browser purchase; page_view, add_to_cart, Meta and the beacon unchanged", async () => {
    decide({ send: false, mode: "none", reason: "server_owned" });
    const flags = await runPage("server");
    expect(flags.ga4BrowserPurchase).toBe(false);
    await settle();
    expect(gtagEvents("purchase")).toHaveLength(0);
    expect(gtagEvents("page_view")).toHaveLength(1);
    expect(gtagEvents("add_to_cart")).toHaveLength(1);
    expectMetaUnchanged();
  });

  it("server mode, browser_fallback order: claim first, then gtag with event_callback, then ONE acknowledgement", async () => {
    decide({ send: true, mode: "enforced", reason: "claimed", claimId: "11111111-2222-4333-8444-555555555555" });
    await runPage("server");
    await waitFor(() => expect(gtagEvents("purchase")).toHaveLength(1));
    // gtag('event','purchase') was called only after the decision was requested and answered
    const purchaseCallIndex = gtag.mock.calls.findIndex(([c, e]) => c === "event" && e === "purchase");
    expect(api.decision.mock.invocationCallOrder[0]!).toBeLessThan(gtag.mock.invocationCallOrder[purchaseCallIndex]!);
    const params = gtagEvents("purchase")[0]![2] as Record<string, unknown>;
    expect(params).toMatchObject({ transaction_id: ORDER, value: 913.75, currency: "EGP", event_timeout: 2000 });
    expect(api.ack).not.toHaveBeenCalled(); // not before gtag's callback
    (params.event_callback as () => void)();
    (params.event_callback as () => void)();
    await waitFor(() => expect(api.ack).toHaveBeenCalledTimes(1));
    expect(api.ack.mock.calls[0]![0]).toMatchObject({ orderId: ORDER, token: TOKEN, claimId: "11111111-2222-4333-8444-555555555555" });
    expectMetaUnchanged();
  });

  it("a page rendered in SHADOW mode whose order the backend (now server) assigned to the server sends nothing", async () => {
    decide({ send: false, mode: "none", reason: "server_owned" });
    const flags = await runPage("shadow");
    expect(flags.ga4BrowserPurchase).toBe(true); // the stale page flag alone would have sent
    await settle();
    expect(gtagEvents("purchase")).toHaveLength(0);
    expectMetaUnchanged();
  });

  it("a page rendered in BROWSER mode (after a rollback) whose server record is sent: nothing", async () => {
    decide({ send: false, mode: "none", reason: "server_sent" });
    await runPage("browser");
    await settle();
    expect(gtagEvents("purchase")).toHaveLength(0);
  });

  it("decision unavailable on a server page: one retry (same attempt id), then nothing — the server or nobody", async () => {
    api.decision.mockRejectedValue(new Error("network"));
    await runPage("server", { hint: { mode: "server", cod: true } });
    await waitFor(() => expect(api.decision).toHaveBeenCalledTimes(2));
    await settle();
    expect(api.decision.mock.calls[0]![0].attemptId).toBe(api.decision.mock.calls[1]![0].attemptId);
    expect(gtagEvents("purchase")).toHaveLength(0);
    expectMetaUnchanged();
  });

  it("D1: decision unavailable on a SHADOW-rendered page: one request; sent only if the order's creation hint rules out server ownership", async () => {
    api.decision.mockRejectedValue(new Error("network"));
    // COD recorded in shadow: the server never sends it → sent as before
    await runPage("shadow", { hint: { mode: "shadow", cod: true } });
    await waitFor(() => expect(gtagEvents("purchase")).toHaveLength(1));
    expect(api.decision).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(api.observe.mock.calls.some(([i]) => i.phase === "decision" && i.outcome === "error" && i.action === "sent")).toBe(true));
    resetPage();
    api.decision.mockClear();
    api.observe.mockClear();
    // stale shadow page, order recorded after activation (server): never sent on a failure
    await runPage("shadow", { hint: { mode: "server", cod: true } });
    await settle();
    expect(gtagEvents("purchase")).toHaveLength(0);
    resetPage();
    // online payment: owner decided at `paid`, possibly by a server instance → not sent
    await runPage("browser", { hint: { mode: "shadow", cod: false } });
    await settle();
    expect(gtagEvents("purchase")).toHaveLength(0);
    expectMetaUnchanged();
  });

  it("no token (order placed before this release / storage cleared): server page sends nothing, browser page sends as before", async () => {
    await runPage("server", { withToken: false });
    await settle();
    expect(api.decision).not.toHaveBeenCalled();
    expect(gtagEvents("purchase")).toHaveLength(0);
    resetPage();
    await runPage("browser", { withToken: false });
    await waitFor(() => expect(gtagEvents("purchase")).toHaveLength(1));
  });

  it("refresh after the purchase: the per-order local marker stops a second Purchase for Meta AND GA4", async () => {
    decide({ send: true, mode: "legacy", reason: "legacy_unmanaged" });
    await runPage("browser");
    await waitFor(() => expect(gtagEvents("purchase")).toHaveLength(1));
    cleanup();
    gtag.mockClear();
    fbq.mockClear();
    api.decision.mockClear();
    render(
      <TrackingProvider ga4PurchaseMode='browser'>
        <ConfirmedOrderThenAddToCart />
      </TrackingProvider>,
    );
    await waitFor(() => expect(gtagEvents("add_to_cart")).toHaveLength(1));
    await settle();
    expect(gtagEvents("purchase")).toHaveLength(0);
    expect(fbqTracks("Purchase")).toHaveLength(0);
    expect(api.decision).not.toHaveBeenCalled();
  });

  it("a missing mode flag (older server build) still asks per order and keeps sending when allowed", async () => {
    saveGa4PurchaseToken({ local: localStorage, session: sessionStorage }, ORDER, TOKEN);
    decide({ send: true, mode: "legacy", reason: "legacy_unmanaged" });
    render(
      <TrackingProvider>
        <ConfirmedOrderThenAddToCart />
      </TrackingProvider>,
    );
    await waitFor(() => expect(gtagEvents("purchase")).toHaveLength(1));
    expect(api.decision).toHaveBeenCalledTimes(1);
  });
});
