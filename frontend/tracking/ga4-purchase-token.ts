/**
 * The per-order GA4 purchase capability token (backend/pixel-tracking/
 * ga4-purchase/browser-token.ts) on the shopper's side, with the order's
 * creation-time ownership hint.
 *
 * Checkout receives both once, in the order.create response, and keeps them
 * next to the order's other per-order confirmation state: sessionStorage
 * for this tab, localStorage so the confirmation page still finds them after
 * a payment-gateway return, and this module's memory for the client-side
 * navigation to the confirmation page when storage is unavailable. Never put
 * in a URL, never sent to GA4 / Meta.
 *
 * Record: { t: token, m: mode the purchase was recorded in at creation
 * (browser | shadow | server), c: 1 = cash on delivery, at: saved (ms) }.
 *
 * Lifetime (Gate 1 D7): removed as soon as the confirmation page has no
 * further use for it — every terminal decision, and after the acknowledgement
 * of an enforced claim — and purged after GA4_TOKEN_TTL_MS in any case. The
 * page emits an order's Purchase once per browser (tracked_purchase marker),
 * so a token is never needed again after its decision. The TTL covers
 * payment-gateway returns and late payments well beyond their practical
 * window; a page reached after it has no token (server-rendered: nothing
 * sent; otherwise sent as before).
 */
type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem"> & {
  readonly length?: number;
  key?: (index: number) => string | null;
};
type Stores = { local?: StorageLike | null; session?: StorageLike | null };

export const ga4PurchaseTokenKey = (orderId: string) => `ga4_purchase_token:${orderId}`;
const PREFIX = "ga4_purchase_token:";
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{32}$/;
export const GA4_TOKEN_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export type CreationMode = "browser" | "shadow" | "server";

export interface Ga4PurchaseTokenRecord {
  token: string;
  /** null = unknown (no hint was returned) */
  mode: CreationMode | null;
  cod: boolean | null;
  savedAt: number | null;
}

const memory = new Map<string, Ga4PurchaseTokenRecord>();

function parse(raw: string | null | undefined): Ga4PurchaseTokenRecord | null {
  if (!raw) return null;
  if (TOKEN_SHAPE.test(raw)) return { token: raw, mode: null, cod: null, savedAt: null };
  try {
    const v = JSON.parse(raw) as { t?: unknown; m?: unknown; c?: unknown; at?: unknown };
    if (typeof v.t !== "string" || !TOKEN_SHAPE.test(v.t)) return null;
    const mode = v.m === "browser" || v.m === "shadow" || v.m === "server" ? v.m : null;
    return {
      token: v.t,
      mode,
      cod: v.c === 1 ? true : v.c === 0 ? false : null,
      savedAt: typeof v.at === "number" && Number.isFinite(v.at) ? v.at : null,
    };
  } catch {
    return null;
  }
}

export function saveGa4PurchaseToken(
  stores: Stores,
  orderId: string,
  token: string | null | undefined,
  hint: { mode?: string | null; cod?: boolean | null } = {},
  now: number = Date.now(),
): void {
  if (!orderId || !token || !TOKEN_SHAPE.test(token)) return;
  const mode = hint.mode === "browser" || hint.mode === "shadow" || hint.mode === "server" ? hint.mode : null;
  const record: Ga4PurchaseTokenRecord = { token, mode, cod: hint.cod ?? null, savedAt: now };
  memory.set(orderId, record);
  const raw = JSON.stringify({ t: token, m: mode, c: hint.cod === true ? 1 : hint.cod === false ? 0 : null, at: now });
  for (const s of [stores.session, stores.local]) {
    try {
      s?.setItem(ga4PurchaseTokenKey(orderId), raw);
    } catch {
      /* private mode / quota: memory still holds it for this page load */
    }
  }
}

export function readGa4PurchaseTokenRecord(stores: Stores, orderId: string): Ga4PurchaseTokenRecord | null {
  for (const s of [stores.session, stores.local]) {
    try {
      const rec = parse(s?.getItem(ga4PurchaseTokenKey(orderId)));
      if (rec) return rec;
    } catch {
      /* unavailable */
    }
  }
  return memory.get(orderId) ?? null;
}

export function readGa4PurchaseToken(stores: Stores, orderId: string): string | null {
  return readGa4PurchaseTokenRecord(stores, orderId)?.token ?? null;
}

export function clearGa4PurchaseToken(stores: Stores, orderId: string): void {
  memory.delete(orderId);
  for (const s of [stores.session, stores.local]) {
    try {
      s?.removeItem(ga4PurchaseTokenKey(orderId));
    } catch {
      /* best-effort */
    }
  }
}

/** Removes records older than the TTL (and unreadable ones). Never throws. */
export function purgeExpiredGa4PurchaseTokens(stores: Stores, now: number = Date.now(), ttlMs: number = GA4_TOKEN_TTL_MS): number {
  let removed = 0;
  for (const s of [stores.session, stores.local]) {
    try {
      if (!s || typeof s.key !== "function" || typeof s.length !== "number") continue;
      const keys: string[] = [];
      for (let i = 0; i < s.length; i++) {
        const k = s.key(i);
        if (k?.startsWith(PREFIX)) keys.push(k);
      }
      for (const k of keys) {
        const rec = parse(s.getItem(k));
        // A record without a save time predates the TTL: treat it as expired.
        if (!rec || rec.savedAt === null || now - rec.savedAt > ttlMs) {
          s.removeItem(k);
          removed++;
        }
      }
    } catch {
      /* best-effort */
    }
  }
  for (const [id, rec] of memory) if (rec.savedAt !== null && now - rec.savedAt > ttlMs) memory.delete(id);
  return removed;
}
