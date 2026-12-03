import { GA4_CID_STORAGE_KEY } from "#root/shared/tracking/ga4-head-snippet";

/**
 * GA4 identifiers checkout reads in the browser right before order.create,
 * for the server-owned GA4 purchase (backend .../identifiers.ts
 * resolveGa4Identity — the server validates every value again and keeps the
 * `_ga` cookie first):
 *
 *   gtagClientId / gtagSessionId — gtag('get', <id>, 'client_id' | 'session_id')
 *   continuityClientId           — localStorage "perce_ga_cid"
 *
 * Checkout performance is the constraint:
 *   - ONE hard deadline (default 300 ms) shared by both gtag reads, which run
 *     in parallel — timeouts never add up;
 *   - gtag missing, gtag.js not loaded (blocked by an ad blocker / still
 *     loading) or gtag throwing → no wait at all;
 *   - never throws, never rejects: checkout places the order with whatever
 *     was available, including nothing.
 * Nothing is invented: an id that does not have gtag.js's shape is dropped.
 */

export interface CollectedGa4Identity {
  gtagClientId?: string;
  gtagSessionId?: string;
  continuityClientId?: string;
}

export const GA4_IDENTITY_TIMEOUT_MS = 300;

type GtagFn = (...args: unknown[]) => void;

export interface Ga4IdentityEnv {
  gtag: GtagFn | null;
  /** gtag.js itself has loaded (not just the inline dataLayer stub). */
  gtagLoaded: boolean;
  measurementId: string | null;
  continuityClientId: string | null;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const CLIENT_ID = /^\d{1,20}\.\d{1,20}$/;
const SESSION_ID = /^\d{1,20}$/;

export function readGa4IdentityEnv(win: Window | undefined = typeof window === "undefined" ? undefined : window): Ga4IdentityEnv {
  const empty: Ga4IdentityEnv = { gtag: null, gtagLoaded: false, measurementId: null, continuityClientId: null };
  if (!win) return empty;
  try {
    const w = win as unknown as Record<string, unknown>;
    const gtag = typeof w.gtag === "function" ? (w.gtag as GtagFn) : null;
    const tag = win.document?.querySelector?.('script[data-pixel-platform="google_ga4"][data-pixel-id]');
    const measurementId = tag?.getAttribute("data-pixel-id") ?? null;
    let continuity: string | null = null;
    try {
      const v = win.localStorage?.getItem(GA4_CID_STORAGE_KEY);
      continuity = v && CLIENT_ID.test(v) ? v : null;
    } catch {
      continuity = null;
    }
    return {
      gtag,
      gtagLoaded: typeof w.google_tag_manager === "object" && w.google_tag_manager !== null,
      measurementId: measurementId && /^G-[A-Z0-9]{4,20}$/i.test(measurementId) ? measurementId : null,
      continuityClientId: continuity,
    };
  } catch {
    return empty;
  }
}

export function collectGa4Identity(env: Ga4IdentityEnv, timeoutMs: number = GA4_IDENTITY_TIMEOUT_MS): Promise<CollectedGa4Identity> {
  const result: CollectedGa4Identity = {};
  if (env.continuityClientId && CLIENT_ID.test(env.continuityClientId)) result.continuityClientId = env.continuityClientId;
  const gtag = env.gtag;
  const mid = env.measurementId;
  if (!gtag || !env.gtagLoaded || !mid) return Promise.resolve(result);

  const setTimer = env.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = env.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  return new Promise<CollectedGa4Identity>((resolve) => {
    let done = false;
    let pending = 2;
    let timer: unknown = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimer(timer);
      resolve(result);
    };
    const answered = () => {
      pending -= 1;
      if (pending <= 0) finish();
    };
    timer = setTimer(finish, Math.max(0, timeoutMs));
    try {
      gtag("get", mid, "client_id", (value: unknown) => {
        if (done) return;
        const v = typeof value === "string" || typeof value === "number" ? String(value) : "";
        if (CLIENT_ID.test(v)) result.gtagClientId = v;
        answered();
      });
      gtag("get", mid, "session_id", (value: unknown) => {
        if (done) return;
        const v = typeof value === "string" || typeof value === "number" ? String(value) : "";
        if (SESSION_ID.test(v)) result.gtagSessionId = v;
        answered();
      });
    } catch {
      finish();
    }
  });
}

/** The one call checkout makes. Never rejects; resolves within `timeoutMs`. */
export async function readGa4IdentityForCheckout(timeoutMs: number = GA4_IDENTITY_TIMEOUT_MS): Promise<CollectedGa4Identity> {
  try {
    return await collectGa4Identity(readGa4IdentityEnv(), timeoutMs);
  } catch {
    return {};
  }
}
