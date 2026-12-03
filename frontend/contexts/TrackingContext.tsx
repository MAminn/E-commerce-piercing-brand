import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useMemo,
  useCallback,
  type ReactNode,
} from "react";
import { v7 } from "uuid";
import {
  TrackingEventName,
  type TrackingEvent,
  type EcommerceEventData,
  type PixelConfig,
  type CustomTrackingEventConfig,
} from "#root/shared/types/pixel-tracking";
import { trackingEventBus } from "#root/shared/utils/tracking-event-bus";
import { getSessionId } from "#root/shared/utils/session-id";
import { sanitizeTrackingUrl } from "#root/shared/utils/tracking-url";
import { trpc } from "#root/shared/trpc/client";
import { PixelAdapterRegistry } from "#root/frontend/pixel-adapters/registry";
import { createAdapterForPlatform } from "#root/frontend/pixel-adapters/factory";
import { CustomEventTriggerManager } from "#root/frontend/tracking/custom-event-triggers";
import { EngagementTracker } from "#root/frontend/pixel-adapters/engagement-tracker";
import { GoogleGA4Adapter, setGa4HitsDisabled } from "#root/frontend/pixel-adapters/google-ga4-adapter";
import { MetaPixelAdapter } from "#root/frontend/pixel-adapters/meta-pixel-adapter";
import { registerPageViewSink } from "#root/frontend/tracking/page-view";
import { createGa4PurchaseGateDeps } from "#root/frontend/tracking/ga4-purchase-gate-client";
import { ensureFbcCookie, hasCookie } from "#root/frontend/tracking/fbc-cookie";
import { readFbcHint, rememberFbclid, safeLocalStorage } from "#root/frontend/tracking/fbc-hint";

/** A beacon copy of an event: META_FBC_FALLBACK may add the kept click id. */
type BeaconTrackingEvent = TrackingEvent & { fbcHint?: string };
import { hashMetaIdentityWeb, type HashedMetaUserData } from "#root/shared/tracking/meta-user-data";

/**
 * META_ADVANCED_MATCHING: how long the first beacon of a page load may wait
 * for Meta's `_fbp` browser-id cookie (written by fbevents.js once it has
 * loaded), so the landing PageView's Conversions API copy carries it.
 * Bounded — after this the beacon goes without it, as before.
 */
export const FBP_WAIT_MAX_MS = 1500;
const FBP_POLL_MS = 100;

/** A signed-in shopper's own account fields (pageContext.clientSession). */
export interface MetaCustomer {
  email?: string | null;
  phone?: string | null;
  name?: string | null;
}

// ─── UTM Parsing ────────────────────────────────────────────────────────────

interface UtmParams {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
}

function parseUtmParams(): UtmParams {
  if (typeof window === "undefined") return {};
  const params = new URLSearchParams(window.location.search);
  const utm: UtmParams = {};
  const src = params.get("utm_source");
  const med = params.get("utm_medium");
  const camp = params.get("utm_campaign");
  const term = params.get("utm_term");
  const content = params.get("utm_content");
  if (src) utm.utmSource = src;
  if (med) utm.utmMedium = med;
  if (camp) utm.utmCampaign = camp;
  if (term) utm.utmTerm = term;
  if (content) utm.utmContent = content;
  return utm;
}

// ─── Context Types ──────────────────────────────────────────────────────────

interface TrackingContextValue {
  trackEvent: (
    eventName: TrackingEventName | string,
    data?: {
      ecommerce?: EcommerceEventData;
      customProperties?: Record<string, unknown>;
      /** A deterministic id (e.g. one per order) so platforms can dedupe. Random when omitted. */
      eventId?: string;
    },
  ) => void;
  sessionId: string;
}

const TrackingContext = createContext<TrackingContextValue | undefined>(
  undefined,
);

// Layout effects run before every passive effect in the tree, children's
// included; the server has no effects at all.
const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

// ─── Provider ───────────────────────────────────────────────────────────────

export function TrackingProvider({
  children,
  disabled = false,
  metaAdvancedMatching = false,
  metaCustomer = null,
  ga4BrowserPurchase = true,
  ga4PurchaseMode,
  metaFbcFallback = false,
}: {
  children: ReactNode;
  /**
   * No pixels, no beacon, no engagement or custom-event tracking while true
   * (TRACKING_EXCLUDE_INTERNAL on /dashboard* routes — see LayoutDefault).
   * trackEvent becomes a no-op. Flipping it tears the adapters down / brings
   * them back.
   */
  disabled?: boolean;
  /**
   * META_ADVANCED_MATCHING (pageContext.trackingFlags): the Meta pixel is
   * initialised with pre-hashed external_id (+ the signed-in shopper's em /
   * ph / fn / ln), `_fbc` is kept from ?fbclid=, and the first beacon waits
   * briefly for `_fbp`.
   */
  metaAdvancedMatching?: boolean;
  /** The signed-in shopper's own account fields; hashed before use. */
  metaCustomer?: MetaCustomer | null;
  /**
   * GA4_PURCHASE_OWNER (pageContext.trackingFlags.ga4BrowserPurchase): false
   * only in server mode — the GA4 tag then skips `purchase`. The Meta pixel,
   * the /api/track beacon (Meta CAPI) and every other GA4 event are
   * unaffected.
   */
  ga4BrowserPurchase?: boolean;
  /**
   * trackingFlags.ga4PurchaseMode — the mode this page was rendered in. The
   * GA4 `purchase` is decided per order by the backend in EVERY mode
   * (frontend/tracking/ga4-purchase-gate.ts); this is only the fallback when
   * no decision can be obtained. Meta and the beacon never consult it.
   */
  ga4PurchaseMode?: "browser" | "shadow" | "server";
  /**
   * META_FBC_FALLBACK (pageContext.trackingFlags.metaFbcFallback): a landing
   * ?fbclid= is kept in localStorage and every /api/track event carries it as
   * `fbcHint` (frontend/tracking/fbc-hint.ts). Off → nothing stored or sent.
   * The browser pixels never see the hint.
   */
  metaFbcFallback?: boolean;
}) {
  const [sessionId, setSessionId] = useState<string>("");
  const metaFbcFallbackRef = useRef(metaFbcFallback);
  metaFbcFallbackRef.current = metaFbcFallback;
  // Read by the adapter effect without being its dependencies: a new
  // clientSession object on every navigation must not tear the pixels down
  // and init them again.
  const metaAdvancedMatchingRef = useRef(metaAdvancedMatching);
  metaAdvancedMatchingRef.current = metaAdvancedMatching;
  const metaCustomerRef = useRef(metaCustomer);
  metaCustomerRef.current = metaCustomer;
  const ga4BrowserPurchaseRef = useRef(ga4BrowserPurchase);
  ga4BrowserPurchaseRef.current = ga4BrowserPurchase;
  const ga4PurchaseModeRef = useRef(ga4PurchaseMode);
  ga4PurchaseModeRef.current = ga4PurchaseMode;
  // One id per page load even when localStorage is unavailable (then
  // getSessionId() returns a new id per call): events and the pixel's
  // external_id must agree.
  const stableSessionIdRef = useRef<string | null>(null);
  const stableSessionId = useCallback(() => {
    if (!stableSessionIdRef.current) stableSessionIdRef.current = getSessionId();
    return stableSessionIdRef.current;
  }, []);
  // Set once tracking has been switched off in this page load. A later
  // re-enable comes from a client navigation (dashboard → storefront), whose
  // PageView +onPageTransitionEnd already emits — no second "initial" one.
  const wasDisabledRef = useRef(disabled);
  const everEnabledRef = useRef(false);
  const utmRef = useRef<UtmParams>({});

  // Initialize session ID and UTM params once
  useEffect(() => {
    setSessionId(stableSessionId());
    utmRef.current = parseUtmParams();
  }, [stableSessionId]);

  // ── Pixel Adapter Wiring ────────────────────────────────────────────────
  const registryRef = useRef<PixelAdapterRegistry | null>(null);
  const hasFiredInitialPageView = useRef(false);
  // Client pixels are only registered once their configs have been fetched.
  // An event emitted before that (a page that tracks on mount right after a
  // full page load — e.g. /order-confirmation's Purchase on the return from
  // a payment gateway) used to reach an empty registry and was lost for
  // every pixel, while the page had already marked it as sent. Such events
  // wait here and are delivered once the adapters are registered.
  const adaptersReadyRef = useRef(false);
  const pendingAdapterEventsRef = useRef<TrackingEvent[]>([]);
  const trackEventRef = useRef<
    (
      eventName: TrackingEventName | string,
      data?: {
        ecommerce?: EcommerceEventData;
        customProperties?: Record<string, unknown>;
        eventId?: string;
      },
    ) => void
  >(() => {});

  // ── Custom Event Triggers ──────────────────────────────────────────────
  const customTriggerRef = useRef<CustomEventTriggerManager | null>(null);

  // ── Engagement Tracker ─────────────────────────────────────────────────
  const engagementRef = useRef<EngagementTracker | null>(null);

  // ── Beacon Buffer ──────────────────────────────────────────────────────
  const eventBufferRef = useRef<BeaconTrackingEvent[]>([]);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // META_ADVANCED_MATCHING: armed once per page load when a Meta pixel was
  // just initialised and `_fbp` is not set yet; released by the cookie or by
  // FBP_WAIT_MAX_MS, whichever comes first.
  const fbpWaitRef = useRef<{ active: boolean; since: number | null }>({
    active: false,
    since: null,
  });
  const flushBufferRef = useRef<() => void>(() => {});

  /** Flush all buffered events to the beacon endpoint via fetch. */
  const flushBuffer = useCallback(() => {
    if (typeof window === "undefined") return;
    const buffer = eventBufferRef.current;
    if (buffer.length === 0) return;

    const wait = fbpWaitRef.current;
    if (wait.active) {
      if (hasCookie(document, "_fbp")) {
        wait.active = false;
      } else {
        const now = Date.now();
        if (wait.since === null) wait.since = now;
        if (now - wait.since < FBP_WAIT_MAX_MS) {
          flushTimerRef.current = setTimeout(() => flushBufferRef.current(), FBP_POLL_MS);
          return;
        }
        wait.active = false;
      }
    }

    const batch = [...buffer];
    eventBufferRef.current = [];

    fetch("/api/track", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: batch }),
      keepalive: true, // ensures delivery even during navigation
      credentials: "same-origin", // send first-party cookies (_ga, _fbp, etc.)
    }).catch(() => {
      // Silent — fire-and-forget
    });
  }, []);
  flushBufferRef.current = flushBuffer;

  /** Add an event to the buffer; auto-flush after 250ms debounce. */
  const bufferEvent = useCallback(
    (event: TrackingEvent) => {
      let beaconEvent: BeaconTrackingEvent = event;
      if (metaFbcFallbackRef.current && typeof window !== "undefined") {
        // Keep a landing ?fbclid= (first sight wins for the same click) and
        // attach the kept click to the beacon copy only. Best-effort.
        try {
          const store = safeLocalStorage();
          rememberFbclid(store, window.location.search);
          const fbcHint = readFbcHint(store);
          if (fbcHint) beaconEvent = { ...event, fbcHint };
        } catch {
          /* best-effort */
        }
      }
      eventBufferRef.current.push(beaconEvent);
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
      flushTimerRef.current = setTimeout(flushBuffer, 250);
    },
    [flushBuffer],
  );

  // ── Visibility change: sendBeacon for guaranteed delivery ──────────────
  useEffect(() => {
    if (typeof document === "undefined") return;

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        const buffer = eventBufferRef.current;
        if (buffer.length === 0) return;

        // Clear the debounce timer so we don't double-send
        if (flushTimerRef.current) {
          clearTimeout(flushTimerRef.current);
          flushTimerRef.current = null;
        }

        const payload = JSON.stringify({ events: [...buffer] });
        eventBufferRef.current = [];

        // navigator.sendBeacon is guaranteed to fire even on page unload
        if (typeof navigator !== "undefined" && navigator.sendBeacon) {
          navigator.sendBeacon(
            "/api/track",
            new Blob([payload], { type: "application/json" }),
          );
        }
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      // Flush any remaining events on unmount
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      if (eventBufferRef.current.length > 0) {
        const payload = JSON.stringify({
          events: [...eventBufferRef.current],
        });
        eventBufferRef.current = [];
        if (typeof navigator !== "undefined" && navigator.sendBeacon) {
          navigator.sendBeacon(
            "/api/track",
            new Blob([payload], { type: "application/json" }),
          );
        }
      }
    };
  }, []);

  const trackEvent = useCallback(
    (
      eventName: TrackingEventName | string,
      data?: {
        ecommerce?: EcommerceEventData;
        customProperties?: Record<string, unknown>;
        eventId?: string;
      },
    ) => {
      if (disabled) return;
      const event: TrackingEvent = {
        eventId: data?.eventId ?? v7(),
        eventName,
        timestamp: Date.now(),
        // PII query params (e.g. a legacy ?email=) never leave the browser
        // inside an event — see shared/utils/tracking-url.ts.
        pageUrl:
          typeof window !== "undefined"
            ? sanitizeTrackingUrl(window.location.href)
            : "",
        referrer:
          typeof document !== "undefined"
            ? sanitizeTrackingUrl(document.referrer)
            : undefined,
        sessionId: sessionId || stableSessionId(),
        ...utmRef.current,
        ecommerce: data?.ecommerce,
        customProperties: data?.customProperties,
      };

      // Emit to the event bus — adapters receive via broadcastEvent subscription
      trackingEventBus.emit(event);

      // Buffer event for server-side beacon relay
      bufferEvent(event);

      // Dev logging
      if (
        typeof window !== "undefined" &&
        window.location.hostname === "localhost"
      ) {
        console.debug("[Tracking]", event.eventName, event);
      }
    },
    [sessionId, bufferEvent, disabled, stableSessionId],
  );
  trackEventRef.current = trackEvent;

  // Client-navigation PageViews (+onPageTransitionEnd) go through trackEvent:
  // browser pixels and the /api/track beacon, one shared event id.
  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined") return;
    return registerPageViewSink(() => {
      trackEventRef.current(TrackingEventName.PAGE_VIEWED);
    });
  }, []);

  // A layout effect, so the bus subscription below exists before any page's
  // own mount effects run (React runs a child's effects before its parent's):
  // an event a page emits on mount is queued, not lost.
  useIsomorphicLayoutEffect(() => {
    // Only run client-side
    if (typeof window === "undefined") return;

    if (disabled) {
      wasDisabledRef.current = true;
      // A gtag.js loaded by an earlier storefront page keeps sending its own
      // enhanced-measurement hits unless switched off for the property.
      setGa4HitsDisabled(true);
      // A Clarity recording already running (client navigation from the
      // storefront into the dashboard) cannot be unloaded — label it.
      if (everEnabledRef.current) {
        try {
          window.clarity?.("set", "perce_dashboard", "true");
        } catch {
          /* best-effort */
        }
      }
      return;
    }
    everEnabledRef.current = true;
    if (wasDisabledRef.current) {
      hasFiredInitialPageView.current = true;
      // Back on the storefront after an internal route: GA4 sends again.
      setGa4HitsDisabled(false);
    }

    const advancedMatching = metaAdvancedMatchingRef.current;
    // Keep an ad click id even if fbevents.js is slow or blocked. Runs before
    // the first beacon flush, so /api/track already sees the cookie.
    if (advancedMatching) {
      try {
        ensureFbcCookie(document, window.location);
      } catch {
        /* best-effort */
      }
    }

    let cancelled = false;
    const registry = new PixelAdapterRegistry();
    registryRef.current = registry;

    const fireInitialPageView = () => {
      if (hasFiredInitialPageView.current) return;
      hasFiredInitialPageView.current = true;
      trackEventRef.current(TrackingEventName.PAGE_VIEWED);
    };

    // PageView first, then whatever the page emitted while configs loaded.
    const markAdaptersReady = () => {
      adaptersReadyRef.current = true;
      fireInitialPageView();
      const pending = pendingAdapterEventsRef.current;
      pendingAdapterEventsRef.current = [];
      for (const event of pending) registry.broadcastEvent(event);
    };

    // Fetch enabled client-side configs and bootstrap adapters
    trpc.pixelTracking.config.listActive
      .query()
      .then(async (result) => {
        if (cancelled) return;
        if (result.success) {
          const configs = result.result as PixelConfig[];

          // Manual advanced matching: hashed here, before the pixel's single
          // init. Without the flag nothing is awaited.
          let metaMatch: HashedMetaUserData | null = null;
          if (advancedMatching && configs.some((c) => c.platform === "meta")) {
            const customer = metaCustomerRef.current;
            try {
              metaMatch = await hashMetaIdentityWeb({
                externalId: stableSessionId(),
                email: customer?.email,
                phone: customer?.phone,
                name: customer?.name,
              });
            } catch {
              metaMatch = null;
            }
            if (cancelled) return;
          }

          let metaInitialised = false;
          for (const config of configs) {
            const adapter = createAdapterForPlatform(config.platform);
            if (adapter) {
              if (adapter instanceof MetaPixelAdapter) {
                adapter.setAdvancedMatching(metaMatch);
                metaInitialised = true;
              }
              if (adapter instanceof GoogleGA4Adapter) {
                adapter.setBrowserPurchase(ga4BrowserPurchaseRef.current);
                adapter.setPurchaseGate(createGa4PurchaseGateDeps(ga4PurchaseModeRef.current));
              }
              adapter.initialize(config);
              registry.register(adapter);
            }
          }

          // The PageView about to be buffered is usually this page load's
          // only chance at a CAPI copy with `_fbp`: give fbevents.js a
          // moment to write it.
          if (advancedMatching && metaInitialised && !hasCookie(document, "_fbp")) {
            fbpWaitRef.current = { active: true, since: null };
          }
        }

        markAdaptersReady();
      })
      .catch(() => {
        // Pixel config fetch failed — gracefully degrade, no pixels fire
        if (
          typeof window !== "undefined" &&
          window.location.hostname === "localhost"
        ) {
          console.debug("[Tracking] Failed to fetch pixel configs");
        }
        if (!cancelled) {
          markAdaptersReady();
        }
      });

    // Subscribe registry.broadcastEvent to the event bus
    const unsubscribe = trackingEventBus.subscribe((event) => {
      if (!adaptersReadyRef.current) {
        pendingAdapterEventsRef.current.push(event);
        return;
      }
      registry.broadcastEvent(event);
    });

    return () => {
      cancelled = true;
      adaptersReadyRef.current = false;
      pendingAdapterEventsRef.current = [];
      unsubscribe();
      registry.destroyAll();
      registryRef.current = null;
    };
  }, [disabled]);

  useEffect(() => {
    if (typeof window === "undefined" || disabled) return;

    let cancelled = false;
    const manager = new CustomEventTriggerManager(
      (eventName, customProperties) => {
        trackEvent(eventName, { customProperties });
      },
    );
    customTriggerRef.current = manager;

    // Fetch active custom event configs
    trpc.pixelTracking.customEvents.listActive
      .query()
      .then((result) => {
        if (cancelled) return;
        if (!result.success) return;
        const configs = result.result as CustomTrackingEventConfig[];
        manager.loadConfigs(configs);
      })
      .catch(() => {
        if (
          typeof window !== "undefined" &&
          window.location.hostname === "localhost"
        ) {
          console.debug("[Tracking] Failed to fetch custom event configs");
        }
      });

    // Listen for test events from the dashboard
    const handleTestEvent = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (detail?.eventName) {
        trackEvent(detail.eventName, {
          customProperties: detail.eventData ?? {},
        });
      }
    };
    window.addEventListener("tracking:custom-event-test", handleTestEvent);

    return () => {
      cancelled = true;
      window.removeEventListener("tracking:custom-event-test", handleTestEvent);
      manager.destroyAll();
      customTriggerRef.current = null;
    };
  }, [trackEvent, disabled]);

  // ── Engagement Tracker Initialization ──────────────────────────────────
  useEffect(() => {
    if (typeof window === "undefined" || disabled) return;

    const tracker = new EngagementTracker((eventName, customProperties) => {
      trackEvent(eventName, { customProperties });
    });
    engagementRef.current = tracker;
    tracker.start();

    return () => {
      tracker.destroy();
      engagementRef.current = null;
    };
  }, [trackEvent, disabled]);

  const value = useMemo<TrackingContextValue>(
    () => ({ trackEvent, sessionId }),
    [trackEvent, sessionId],
  );

  return (
    <TrackingContext.Provider value={value}>
      {children}
    </TrackingContext.Provider>
  );
}

// ─── Hook ───────────────────────────────────────────────────────────────────

export function useTracking(): TrackingContextValue {
  const context = useContext(TrackingContext);
  if (!context) {
    throw new Error("useTracking must be used within a TrackingProvider");
  }
  return context;
}
