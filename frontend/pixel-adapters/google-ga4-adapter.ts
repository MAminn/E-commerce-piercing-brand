import {
  PixelPlatform,
  TrackingEventName,
  PLATFORM_EVENT_MAP,
  type PixelConfig,
  type TrackingEvent,
  type TrackingProductItem,
} from "#root/shared/types/pixel-tracking";
import type { PixelAdapter } from "./types";
import { runGa4PurchaseGate, type Ga4PurchaseGateDeps } from "#root/frontend/tracking/ga4-purchase-gate";

// ─── Window augmentation ────────────────────────────────────────────────────
// window.dataLayer and window.gtag are already declared in pages/+Head.tsx.
// We do NOT re-declare them here to avoid conflicting types.

// ─── GA4-specific parameter builders ────────────────────────────────────────

function toGA4Item(item: TrackingProductItem): Record<string, unknown> {
  const ga4Item: Record<string, unknown> = {
    item_id: item.itemId,
    item_name: item.itemName,
  };
  if (item.price !== undefined) ga4Item.price = item.price;
  if (item.quantity !== undefined) ga4Item.quantity = item.quantity;
  if (item.category) ga4Item.item_category = item.category;
  if (item.brand) ga4Item.item_brand = item.brand;
  if (item.variant) ga4Item.item_variant = item.variant;
  return ga4Item;
}

function buildGA4Params(event: TrackingEvent): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const ecom = event.ecommerce;
  if (!ecom) return params;

  if (ecom.currency) params.currency = ecom.currency;
  if (ecom.value !== undefined) params.value = ecom.value;
  if (ecom.transactionId) params.transaction_id = ecom.transactionId;
  if (ecom.tax !== undefined) params.tax = ecom.tax;
  if (ecom.shipping !== undefined) params.shipping = ecom.shipping;
  if (ecom.coupon) params.coupon = ecom.coupon;
  if (ecom.searchQuery) params.search_term = ecom.searchQuery;

  if (ecom.items && ecom.items.length > 0) {
    params.items = ecom.items.map(toGA4Item);
  }

  return params;
}

// ─── Internal-route opt-out ─────────────────────────────────────────────────

/**
 * Google's documented per-property opt-out: while `window['ga-disable-<ID>']`
 * is true, gtag.js sends nothing for that measurement id — including its own
 * enhanced-measurement hits (history-change page_view, scroll, clicks), which
 * our adapter never sees. A1 tears our adapters down on internal routes, but a
 * gtag.js already loaded by a storefront page (client navigation into the
 * dashboard) cannot be unloaded, so this is what silences it there.
 *
 * Applies to every GA4 tag on the page (SSR-rendered or adapter-injected —
 * both carry data-pixel-platform="google_ga4" data-pixel-id="G-…").
 */
export function setGa4HitsDisabled(disabled: boolean): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const tags = document.querySelectorAll<HTMLScriptElement>('script[data-pixel-platform="google_ga4"][data-pixel-id]');
  const w = window as unknown as Record<string, unknown>;
  for (const tag of tags) {
    const id = tag.getAttribute("data-pixel-id");
    if (id) w[`ga-disable-${id}`] = disabled;
  }
}

// ─── Google GA4 Adapter ─────────────────────────────────────────────────────

const GA4_EVENT_MAP = PLATFORM_EVENT_MAP[PixelPlatform.GOOGLE_GA4];

export class GoogleGA4Adapter implements PixelAdapter {
  readonly platform = PixelPlatform.GOOGLE_GA4;

  private loaded = false;
  private enabled = false;
  private measurementId = "";
  private scriptElement: HTMLScriptElement | null = null;
  /**
   * GA4_PURCHASE_OWNER: false only while the SERVER owns the GA4 purchase
   * (pageContext.trackingFlags.ga4BrowserPurchase). Then `purchase` alone is
   * skipped here; every other GA4 event is sent as before.
   */
  private browserPurchase = true;

  /** Call before initialize(); defaults to true (browser sends purchase). */
  setBrowserPurchase(enabled: boolean): void {
    this.browserPurchase = enabled;
  }

  /**
   * The per-order GA4 purchase decision (frontend/tracking/ga4-purchase-gate.ts).
   * When set, `purchase` is sent ONLY after the backend allowed it for that
   * order — in every mode — and the mode flag above is not consulted. Every
   * other GA4 event is untouched.
   */
  private purchaseGate: Ga4PurchaseGateDeps | null = null;

  setPurchaseGate(deps: Ga4PurchaseGateDeps | null): void {
    this.purchaseGate = deps;
  }

  initialize(config: PixelConfig): void {
    if (typeof window === "undefined") return;
    this.measurementId = config.pixelId;
    this.enabled = config.enabled;

    this.injectSdk();

    // Only initialize gtag if not already set up by SSR (+Head.tsx)
    if (typeof window.gtag !== "function") {
      const dataLayer = (window.dataLayer = window.dataLayer || []);
      window.gtag = function gtag(...args: unknown[]) {
        dataLayer.push(args);
      };
      window.gtag("js", new Date());
      window.gtag("config", this.measurementId, {
        send_page_view: false,
      });
    }

    this.loaded = true;
  }

  destroy(): void {
    // The gtag.js tag is left in place: removing a loaded script does not
    // unload it, and keeping it lets a later initialize() (tracking switched
    // back on after a dashboard visit) find it instead of loading gtag.js a
    // second time.
    this.scriptElement = null;
    this.loaded = false;
    this.enabled = false;
  }

  trackEvent(event: TrackingEvent): void {
    if (!this.loaded || !this.enabled) return;
    if (typeof window === "undefined" || typeof window.gtag !== "function")
      return;

    const ga4EventName = GA4_EVENT_MAP[event.eventName as TrackingEventName];

    if (event.eventName === TrackingEventName.CHECKOUT_COMPLETED && this.purchaseGate) {
      this.sendGatedPurchase(event, this.purchaseGate);
      return;
    }

    // No gate (older wiring): server-owned GA4 purchase per the page flag.
    if (!this.browserPurchase && event.eventName === TrackingEventName.CHECKOUT_COMPLETED) return;

    if (ga4EventName) {
      const params = buildGA4Params(event);
      window.gtag("event", ga4EventName, params);
    } else {
      // Custom / unmapped events — send with our canonical name
      const params = buildGA4Params(event);
      window.gtag("event", event.eventName, params);
    }
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private sendGatedPurchase(event: TrackingEvent, gate: Ga4PurchaseGateDeps): void {
    const orderId = event.ecommerce?.transactionId;
    // A Purchase without its order cannot be decided: never sent.
    if (!orderId) return;
    const ga4EventName = GA4_EVENT_MAP[TrackingEventName.CHECKOUT_COMPLETED] ?? "purchase";
    const params = buildGA4Params(event);
    const send = (onDispatched?: () => void) => {
      if (typeof window === "undefined" || typeof window.gtag !== "function") return;
      window.gtag(
        "event",
        ga4EventName,
        onDispatched ? { ...params, event_callback: onDispatched, event_timeout: 2000 } : params,
      );
    };
    void runGa4PurchaseGate(orderId, send, gate).catch(() => {});
  }

  private injectSdk(): void {
    // Check if the script was already injected by SSR (+Head.tsx)
    const existingScript = document.querySelector(
      `script[data-pixel-platform="google_ga4"][data-pixel-id="${this.measurementId}"]`,
    ) as HTMLScriptElement | null;

    if (existingScript) {
      // SSR already injected the script — just track a reference for cleanup
      this.scriptElement = existingScript;
      return;
    }

    const script = document.createElement("script");
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${this.measurementId}`;
    script.setAttribute("data-pixel-platform", "google_ga4");
    script.setAttribute("data-pixel-id", this.measurementId);
    this.scriptElement = script;

    const firstScript = document.getElementsByTagName("script")[0];
    if (firstScript?.parentNode) {
      firstScript.parentNode.insertBefore(script, firstScript);
    } else {
      document.head.appendChild(script);
    }
  }
}
