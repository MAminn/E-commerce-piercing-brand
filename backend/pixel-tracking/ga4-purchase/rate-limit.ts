/**
 * Fixed-window limits for the public GA4 purchase decision / ack / observe
 * endpoints, on top of the app-wide @fastify/rate-limit (600 / min / IP).
 *
 * Three windows, checked in this order (Gate 1 D6):
 *
 *   1. per IP, every call (before any database read) — bounds database work
 *      per address. Sized for carrier-grade NAT: Egyptian mobile carriers
 *      put many shoppers behind one IP, and a real confirmation page makes
 *      at most 4 calls per order (decision, one retry on server pages, ack
 *      or two observations, one telemetry report), so 120 / min is ~30
 *      orders per minute from ONE address — far above Percé's whole-store
 *      order rate.
 *   2. per IP, UNAUTHORISED calls only (wrong / missing token) — a token
 *      prober is cut off without touching shoppers whose calls authenticate.
 *   3. per ORDER, AUTHORISED calls only — someone who knows an order id
 *      (it is the GA4 / Meta transaction_id) but not its token cannot use
 *      up that order's allowance and so cannot block its real confirmation
 *      page. Before this, unauthorised calls counted against the order.
 *
 * In-memory and per process, like /api/track's limiter: with several
 * instances each enforces its own windows. Keys are an IP and an order id;
 * neither is logged.
 */
export class FixedWindowLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxKeys = 50_000,
  ) {}

  /** true = over the limit (refuse). Counts the call. */
  limited(key: string, now: number = Date.now()): boolean {
    const entry = this.hits.get(key);
    if (!entry || now >= entry.resetAt) {
      if (this.hits.size >= this.maxKeys) this.prune(now);
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return false;
    }
    entry.count += 1;
    return entry.count > this.max;
  }

  reset(): void {
    this.hits.clear();
  }

  private prune(now: number): void {
    for (const [key, entry] of this.hits) if (now >= entry.resetAt) this.hits.delete(key);
    // Still full of live windows: drop the oldest rather than grow unbounded.
    if (this.hits.size >= this.maxKeys) {
      const drop = this.hits.size - Math.floor(this.maxKeys / 2);
      let i = 0;
      for (const key of this.hits.keys()) {
        if (i++ >= drop) break;
        this.hits.delete(key);
      }
    }
  }
}

/** 1. Per IP, every call. */
export const GA4_BROWSER_IP_LIMIT = { max: 120, windowMs: 60_000 };
/** 2. Per IP, unauthorised calls only. */
export const GA4_BROWSER_UNAUTHORIZED_IP_LIMIT = { max: 30, windowMs: 60_000 };
/** 3. Per order, authorised calls only. */
export const GA4_BROWSER_ORDER_LIMIT = { max: 12, windowMs: 60_000 };

export const ga4BrowserIpLimiter = new FixedWindowLimiter(GA4_BROWSER_IP_LIMIT.max, GA4_BROWSER_IP_LIMIT.windowMs);
export const ga4BrowserUnauthorizedIpLimiter = new FixedWindowLimiter(
  GA4_BROWSER_UNAUTHORIZED_IP_LIMIT.max,
  GA4_BROWSER_UNAUTHORIZED_IP_LIMIT.windowMs,
);
export const ga4BrowserOrderLimiter = new FixedWindowLimiter(GA4_BROWSER_ORDER_LIMIT.max, GA4_BROWSER_ORDER_LIMIT.windowMs);

const ipKey = (ip: string | null | undefined) => `ip:${ip || "unknown"}`;

/** 1. Every call, before the token is checked. */
export function ga4BrowserIpLimited(ip: string | null | undefined, now: number = Date.now()): boolean {
  return ga4BrowserIpLimiter.limited(ipKey(ip), now);
}

/** 2. Only after a call failed authorisation. */
export function ga4BrowserUnauthorizedLimited(ip: string | null | undefined, now: number = Date.now()): boolean {
  return ga4BrowserUnauthorizedIpLimiter.limited(ipKey(ip), now);
}

/** 3. Only after a call passed authorisation. */
export function ga4BrowserOrderLimited(orderId: string, now: number = Date.now()): boolean {
  return ga4BrowserOrderLimiter.limited(`order:${orderId}`, now);
}

export function resetGa4BrowserLimiters(): void {
  ga4BrowserIpLimiter.reset();
  ga4BrowserUnauthorizedIpLimiter.reset();
  ga4BrowserOrderLimiter.reset();
}
