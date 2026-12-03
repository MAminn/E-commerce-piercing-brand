/**
 * Tracking feature flags, read from the server environment (Coolify).
 *
 * Flags default OFF unless documented otherwise below; flipping one and
 * restarting the app is the rollback for the change it guards.
 *
 * Only the flags in ClientTrackingFlags reach the browser (via
 * pageContext.trackingFlags, see pages/+config.ts passToClient). None of them
 * is a secret.
 */

import { browserSendsGa4Purchase, ga4PurchaseModeForPages, type Ga4PurchaseOwner } from "./ga4-purchase-owner";

type Env = Record<string, string | undefined>;

export function isEnvFlagOn(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes" || v === "on";
}

/** An explicit "switch it off" value. Unset / empty / anything else is not. */
export function isEnvFlagOff(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === "false" || v === "0" || v === "no" || v === "off";
}

export interface ClientTrackingFlags {
  /**
   * TRACKING_EXCLUDE_INTERNAL — no pixels, no beacon, no engagement tracking
   * and no GA4 tag on internal routes (/dashboard*, /admin* — see
   * shared/utils/tracking-routes.ts); /api/track drops events whose page is
   * an internal URL. Storefront events are never dropped by role.
   *
   * DEFAULT ON (since 2026-11-12): only an explicit false/0/no/off turns it
   * off. A1 shipped default-off and the production env never set it, so
   * staff dashboard traffic kept reaching GA4/Meta.
   */
  excludeDashboard: boolean;
  /**
   * META_ADVANCED_MATCHING — Meta match quality (EMQ):
   * - browser pixel: manual advanced matching at `init` with pre-hashed
   *   external_id (our random tracking id) and, for a signed-in shopper,
   *   their account em / ph / fn / ln; a first-party _fbc cookie from
   *   ?fbclid=; the first beacon briefly waits for Meta's _fbp cookie
   * - Conversions API: hashed external_id on every event, hashed account
   *   fields for a signed-in shopper, and for a Purchase the hashed fields of
   *   the verified order it names
   *
   * DEFAULT ON (2026-11-13): only an explicit false/0/no/off turns it off,
   * which restores the previous user_data exactly (IP, UA, fbp, fbc).
   */
  metaAdvancedMatching: boolean;
  /**
   * GA4_PURCHASE_OWNER (see shared/config/ga4-purchase-owner.ts) — false
   * only while the server effectively owns the GA4 `purchase`: the browser
   * GA4 tag then skips `purchase` and nothing else. True in `browser` and
   * `shadow` mode, and whenever the server is not confirmed ready.
   */
  ga4BrowserPurchase: boolean;
  /**
   * META_FBC_FALLBACK — Meta click-id continuity without any database lookup:
   * the browser keeps the landing `?fbclid=` in localStorage ("perce_fbc")
   * and every beacon event carries an `fbcHint`; the server uses it for the
   * Conversions API copy only when the request has no `_fbc` cookie (see
   * frontend/tracking/fbc-hint.ts, backend/pixel-tracking/meta-server-feed.ts).
   * Never stored.
   *
   * DEFAULT ON (2026-11-15): only an explicit false/0/no/off turns it off —
   * then the browser stores and sends nothing and the server ignores hints.
   */
  metaFbcFallback: boolean;
  /**
   * GA4_CLIENT_ID_CONTINUITY — the SSR gtag snippet (pages/+Head.tsx) keeps
   * the `_ga` client id in localStorage ("perce_ga_cid") and, only when the
   * `_ga` cookie is missing, passes the stored id as `client_id` to the
   * first `gtag("config")`. Never invents an id, never overrides a valid
   * `_ga` (see shared/tracking/ga4-head-snippet.ts).
   *
   * DEFAULT ON (2026-11-15): only an explicit false/0/no/off turns it off,
   * which restores the previous snippet byte for byte.
   */
  ga4ClientIdContinuity: boolean;
  /**
   * The EFFECTIVE GA4_PURCHASE_OWNER when this page was rendered. A HINT only:
   * the confirmation page asks the backend for a per-order decision in every
   * mode (frontend/tracking/ga4-purchase-gate.ts) and uses this value only
   * when that decision cannot be obtained — `server` then means "do not send",
   * anything else "send as before".
   */
  ga4PurchaseMode: Ga4PurchaseOwner;
}

export function readClientTrackingFlags(env: Env = process.env): ClientTrackingFlags {
  return {
    excludeDashboard: !isEnvFlagOff(env.TRACKING_EXCLUDE_INTERNAL),
    metaAdvancedMatching: !isEnvFlagOff(env.META_ADVANCED_MATCHING),
    ga4BrowserPurchase: browserSendsGa4Purchase(),
    metaFbcFallback: !isEnvFlagOff(env.META_FBC_FALLBACK),
    ga4ClientIdContinuity: !isEnvFlagOff(env.GA4_CLIENT_ID_CONTINUITY),
    ga4PurchaseMode: ga4PurchaseModeForPages(),
  };
}
