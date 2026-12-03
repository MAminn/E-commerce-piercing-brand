import Navbar from "#root/components/globals/Navbar.jsx";
import { EditorialNavbar } from "#root/components/template-system/editorial/EditorialNavbar";
import { MinimalNavbar } from "#root/components/template-system/minimal/MinimalNavbar";
import { MinimalFooter } from "#root/components/template-system/minimal/MinimalFooter";
import { MinimalComingSoonPage } from "#root/components/template-system/minimal/MinimalComingSoonPage";
import { MinimalI18nProvider } from "#root/lib/i18n/MinimalI18nContext";
import { Footer } from "#root/components/globals/Footer";
import { useContext, useEffect, useRef, useState, memo } from "react";
import "./style.css";
import { toast, Toaster } from "sonner";
import { CartToastContainer } from "#root/components/ui/cart-toast";
import { EntryPopup } from "#root/components/EntryPopup";
import { StickyCartBar } from "#root/components/ui/StickyCartBar";
import { SocialProofToast } from "#root/components/storefront/social-proof/SocialProofToast";
import type { ClientSession } from "#root/backend/auth/shared/entities.js";
import { usePageContext } from "vike-react/usePageContext";
import { AuthContext } from "#root/context/AuthContext.js";
import { CartProvider } from "#root/lib/context/CartContext";
import {
  TemplateProvider,
  useTemplate,
} from "#root/frontend/contexts/TemplateContext";
import { TrackingProvider } from "#root/frontend/contexts/TrackingContext";
import { isDashboardPath } from "#root/shared/utils/tracking-routes";
import { Toaster as ShadcnToaster } from "#root/components/ui/toaster";
import {
  NavbarModeContext,
  getNavbarMode,
} from "#root/components/globals/NavbarContext";
import { LayoutSettingsContext } from "#root/frontend/contexts/LayoutSettingsContext";
import type { LayoutSettings } from "#root/shared/types/layout-settings";
import { DEFAULT_LAYOUT_SETTINGS } from "#root/shared/types/layout-settings";
import { getStoreOwnerId } from "#root/shared/config/store";
import { trpc } from "#root/shared/trpc/client.js";
import { authClient } from "#root/lib/auth-client.js";

/**
 * Conditionally render the global footer.
 * When the editorial landing template is active on the homepage,
 * EditorialChrome provides its own footer — skip the global one so
 * there's no double-footer flash during SSR/hydration.
 */
/**
 * Landing templates that render their own navbar AND footer (EditorialChrome,
 * NoirChrome). On pages using one of these, the global chrome must not render
 * at all.
 *
 * This used to be handled client-side only: each chrome component set a
 * `data-*-chrome` attribute on <html> in a `useEffect`, and scoped CSS in
 * layouts/style.css hid `#global-navbar` / `#global-footer`. Because
 * `useEffect` never runs during SSR, the server emitted BOTH chromes — two
 * <nav> landmarks and two footers in the HTML — and one of them vanished on
 * hydration as a visible flash.
 *
 * The template selection is SSR-injected (pages/+config.ts `passToClient`) and
 * TemplateContext initialises from it synchronously, so the decision can be
 * made at render time on both server and client — identical markup, no flash,
 * no hydration mismatch. The CSS rules stay as a harmless backstop.
 */
const TEMPLATES_WITH_OWN_CHROME = new Set([
  "landing-editorial",
  "landing-noir",
]);

function useTemplateOwnsChrome(): boolean {
  const { getTemplateId } = useTemplate();
  const { urlPathname } = usePageContext();
  // These chromes are rendered by the landing template, which only mounts on
  // the homepage — every other route still needs the global shell.
  if (urlPathname !== "/") return false;
  const landing = getTemplateId("landing");
  return !!landing && TEMPLATES_WITH_OWN_CHROME.has(landing);
}

/**
 * The footer follows the same selector as the navbar.
 *
 * It used to key off `templateSelection.landing === "landing-minimal"` while
 * the navbar keyed off `layoutSettings.header.navbarStyle`. Those are two
 * independent settings, so an admin who left the shell on minimal but chose a
 * different homepage template got the minimal navbar (Arabic toggle, live
 * search, bottom nav) above a completely different footer from the old
 * default shell — two visual families stacked on the same page, on every
 * route in the buying journey.
 *
 * `landing-minimal` is still honoured on its own so nothing regresses for a
 * store that set the template but not the shell.
 */
function GlobalFooter({ isMinimal }: { isMinimal: boolean }) {
  const { getTemplateId } = useTemplate();

  const landingTemplate = getTemplateId("landing");
  if (isMinimal || landingTemplate === "landing-minimal") {
    return (
      <div id='global-footer'>
        <MinimalFooter />
      </div>
    );
  }

  return (
    <div id='global-footer'>
      <Footer />
    </div>
  );
}

// Memoized Content component to prevent unnecessary re-renders
const Content = memo(({ children }: { children: React.ReactNode }) => {
  const pageContext = usePageContext();
  const [session, setSession] = useState<ClientSession | null>(
    pageContext.clientSession ?? null,
  );

  // PRIMARY: Sync session from SSR page context on navigation
  useEffect(() => {
    if (pageContext.clientSession) {
      setSession(pageContext.clientSession);
    }
  }, [pageContext]);

  // FALLBACK: If SSR didn't provide a session (proxy hiccup, CDN cache, etc.),
  // ask the server directly — the httpOnly cookie is still sent with fetch.
  useEffect(() => {
    if (session) return; // already have a session, skip
    let cancelled = false;

    fetch("/api/auth/me", { credentials: "same-origin" })
      .then((r) => {
        if (!r.ok) return null;
        return r.json();
      })
      .then((data) => {
        if (cancelled) return;
        if (data?.success && data.result) {
          // Ensure expiresAt is a Date object on the client
          const restored: ClientSession = {
            ...data.result,
            expiresAt:
              data.result.expiresAt instanceof Date
                ? data.result.expiresAt
                : new Date(data.result.expiresAt),
          };
          setSession(restored);
        }
      })
      .catch(() => {
        /* silent — user is simply not logged in */
      });

    return () => {
      cancelled = true;
    };
  }, []); // runs once on mount

  const logout = async () => {
    try {
      await authClient.signOut();
    } catch (err) {
      console.error("Logout error:", err);
    }
    setSession(null);
    window.location.href = "/";
  };

  const isDashboardRoute = pageContext.urlPathname.startsWith("/dashboard");
  const isChromelessRoute = pageContext.urlPathname === "/links";
  const navbarMode = getNavbarMode(pageContext.urlPathname);

  return (
    <AuthContext.Provider value={{ session, logout }}>
      <CartProvider>
        <TemplateProvider>
          <LayoutShell
            isDashboardRoute={isDashboardRoute || isChromelessRoute}
            navbarMode={navbarMode}>
            {children}
          </LayoutShell>
        </TemplateProvider>
      </CartProvider>
    </AuthContext.Provider>
  );
});

/**
 * Inner shell that lives inside TemplateProvider so it can
 * use useTemplate() to fetch template-scoped layout settings.
 */
function LayoutShell({
  children,
  isDashboardRoute,
  navbarMode,
}: {
  children: React.ReactNode;
  isDashboardRoute: boolean;
  navbarMode: ReturnType<typeof getNavbarMode>;
}) {
  const { getTemplateId } = useTemplate();
  const pageContext = usePageContext();
  const ssrLayoutSettings = pageContext.layoutSettingsData as
    | LayoutSettings
    | undefined;

  // Initialise from SSR data if available — prevents flicker
  const [layoutSettings, setLayoutSettings] = useState<LayoutSettings>(
    ssrLayoutSettings ?? DEFAULT_LAYOUT_SETTINGS,
  );

  // Fetch CMS layout settings (template-scoped) — only if SSR didn't provide them
  useEffect(() => {
    if (ssrLayoutSettings) return; // SSR already provided, skip client fetch
    const activeLandingTemplate = getTemplateId("landing") ?? undefined;
    trpc.layout.getSettings
      .query({
        merchantId: getStoreOwnerId(),
        templateId: activeLandingTemplate,
      })
      .then((res) => {
        if (res.success && res.result) {
          setLayoutSettings(res.result);
        }
      })
      .catch((err) => {
        console.error("Failed to fetch layout settings:", err);
      });
  }, [getTemplateId, ssrLayoutSettings]);

  const isMinimal = layoutSettings.header.navbarStyle === "minimal";
  // The minimal (Percé) header is a solid bar on every route — there is no
  // transparent state for a hero to run up behind — so its homepage takes the
  // solid-mode spacer like any other page. /shop and /categories keep
  // overlay mode: their listing clears the header itself
  // (.perce-header-offset). The alternative shells keep their own modes.
  const shellNavbarMode =
    isMinimal && navbarMode === "overlay" && pageContext.urlPathname === "/"
      ? "solid"
      : navbarMode;
  const templateOwnsChrome = useTemplateOwnsChrome();
  // Suppress the global navbar/footer wherever the active landing template
  // brings its own — decided at render time so SSR and hydration agree.
  const showGlobalChrome = !isDashboardRoute && !templateOwnsChrome;
  // TRACKING_EXCLUDE_INTERNAL: no pixels, beacon or engagement tracking on
  // /dashboard* (route-based only — storefront events are never dropped by
  // role, staff may place real orders).
  const trackingDisabled = Boolean(
    pageContext.trackingFlags?.excludeDashboard &&
      isDashboardPath(pageContext.urlPathname),
  );

  // ── Coming-soon gate (minimal template only) ──────────────────────────────
  const { session } = useContext(AuthContext);
  const isAdmin = session?.role === "admin" || session?.role === "superadmin";
  const [comingSoonMode, setComingSoonMode] = useState(false);
  const BYPASS_PATHS = ["/login", "/register", "/api", "/dashboard"];

  useEffect(() => {
    if (!isMinimal) return;
    trpc.settings.getComingSoonMode
      .query()
      .then((res) => {
        if (res.success) setComingSoonMode(res.result);
      })
      .catch(() => {});
  }, [isMinimal]);

  const shouldShowComingSoon =
    isMinimal &&
    !isDashboardRoute &&
    comingSoonMode &&
    !isAdmin &&
    !BYPASS_PATHS.some((p) => pageContext.urlPathname.startsWith(p));

  const renderNavbar = () => {
    switch (layoutSettings.header.navbarStyle) {
      case "editorial":
        return <EditorialNavbar />;
      case "minimal":
        return <MinimalNavbar />;
      default:
        return <Navbar lang='en' />;
    }
  };

  // If coming-soon mode is active for a non-admin, show the coming-soon page
  if (shouldShowComingSoon) {
    return isMinimal ? (
      <MinimalI18nProvider overrides={layoutSettings.translationOverrides}>
        <LayoutSettingsContext.Provider value={layoutSettings}>
          <MinimalComingSoonPage />
          <Toaster />
          <ShadcnToaster />
        </LayoutSettingsContext.Provider>
      </MinimalI18nProvider>
    ) : null;
  }

  const inner = (
    <LayoutSettingsContext.Provider value={layoutSettings}>
      <NavbarModeContext.Provider value={shellNavbarMode}>
        <TrackingProvider
          disabled={trackingDisabled}
          metaAdvancedMatching={Boolean(pageContext.trackingFlags?.metaAdvancedMatching)}
          // Missing flag (older server) = the browser keeps sending purchase.
          ga4BrowserPurchase={pageContext.trackingFlags?.ga4BrowserPurchase !== false}
          // Fallback hint only; the purchase itself is decided per order.
          ga4PurchaseMode={pageContext.trackingFlags?.ga4PurchaseMode}
          metaFbcFallback={Boolean(pageContext.trackingFlags?.metaFbcFallback)}
          metaCustomer={session}>
          <main
            id='page-content'
            /* Storefront routes inherit their base family from the
               --font-body custom property (.storefront-shell rule in
               layouts/style.css) so an admin's Typography choice applies to
               every element, not just the handful of tags listed there.
               Dashboard routes keep the fixed Poppins utility — internal
               tooling must not follow the public brand font. */
            className={`bg-background h-full text-foreground w-full${isDashboardRoute ? " font-poppins" : " storefront-shell"}${isMinimal && !isDashboardRoute ? " minimal-template" : ""}`}>
            {showGlobalChrome && (
              <GlobalNavbarChrome navbarMode={shellNavbarMode}>
                {renderNavbar()}
              </GlobalNavbarChrome>
            )}
            {isDashboardRoute ? (
              <div dir='ltr' style={{ direction: "ltr" }}>
                {children}
              </div>
            ) : (
              children
            )}
            {showGlobalChrome && <GlobalFooter isMinimal={isMinimal} />}
            {!isDashboardRoute && <CartToastContainer />}
            {!isDashboardRoute && <EntryPopup />}
            {/* CMS-controlled recent-order toast (ported from Mach; ships
                disabled). Same storefront-shell gate as the Percé chrome —
                it is drawn in the Percé card language and reads the minimal
                shell's translations. The component keeps its own route
                exclusion list (checkout, cart, auth, account…), so mounting
                it here does not mean showing it everywhere. */}
            {!isDashboardRoute && isMinimal && <SocialProofToast />}
            {/* Minimal template: phones reach the bag from the header and
                the offers page from the menu, so this offer/bag bar is
                desktop-only there. There is no mobile bottom nav. */}
            {!isDashboardRoute && !isMinimal && <StickyCartBar />}
            {!isDashboardRoute && isMinimal && <StickyCartBar desktopOnly />}
            {/* Toasts sit at the top on the minimal template, clear of the
                PDP and cart sticky bars at the bottom of a phone screen. */}
            <Toaster position={isMinimal ? "top-center" : undefined} />
            <ShadcnToaster />
          </main>
        </TrackingProvider>
      </NavbarModeContext.Provider>
    </LayoutSettingsContext.Provider>
  );

  // Read SSR locale from pageContext to prevent EN→AR flicker
  const ssrLocale = pageContext.ssrLocale as "en" | "ar" | undefined;

  // Wrap in MinimalI18nProvider only when the minimal navbar/template is active
  if (isMinimal) {
    return (
      <MinimalI18nProvider
        overrides={layoutSettings.translationOverrides}
        ssrLocale={ssrLocale}>
        {inner}
      </MinimalI18nProvider>
    );
  }
  return inner;
}

// Display name for the memoized component
Content.displayName = "Content";

/**
 * GlobalNavbarChrome
 *
 * Single fixed wrapper for the announcement banner + navbar so they stack as
 * normal-flow siblings (no overlap regardless of how many lines the banner
 * wraps to). A ResizeObserver tracks the chrome's actual height and applies a
 * matching spacer below — only in solid mode. In overlay mode (homepage with
 * hero), the chrome floats over the hero and no spacer is rendered.
 */
function GlobalNavbarChrome({
  navbarMode,
  children,
}: {
  navbarMode: ReturnType<typeof getNavbarMode>;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const isOverlay = navbarMode === "overlay";

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof window === "undefined") return;

    const update = () => {
      const h = el.getBoundingClientRect().height;
      setHeight(h);
      // Publish the real height so overlay-mode pages (the homepage hero)
      // can clear the fixed chrome with `.perce-header-offset` instead of a
      // hardcoded `mt-24` that only happened to match one navbar variant.
      document.documentElement.style.setProperty(
        "--perce-header-measured",
        `${h}px`,
      );
    };
    update();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(update);
      ro.observe(el);
    }
    window.addEventListener("resize", update, { passive: true });
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
      document.documentElement.style.removeProperty("--perce-header-measured");
    };
  }, []);

  return (
    <>
      <div
        ref={ref}
        id='global-navbar'
        style={{ zIndex: "var(--perce-z-header)" }}
        className='fixed inset-x-0 top-0'>
        {/* Slot for page-level promo/announcement banners (portal target).
            Pages render their banner here so it stacks above the navbar
            and the chrome's measured height includes it automatically. */}
        <div id='chrome-banner-slot' />
        {children}
      </div>
      {/* Spacer — only in solid mode so page content isn't hidden behind the
          fixed chrome. Auto-adjusts as banner wraps to 1/2/3 lines. Until the
          chrome has been measured it takes the header's server-render height
          (--perce-header-offset) instead of 0, so the page does not drop by a
          whole header when hydration measures it. */}
      {!isOverlay && (
        <div aria-hidden='true' style={{ height: height || "var(--perce-header-offset)" }} />
      )}
    </>
  );
}

export default function LayoutDefault({
  children,
}: {
  children: React.ReactNode;
}) {
  return <Content>{children}</Content>;
}
