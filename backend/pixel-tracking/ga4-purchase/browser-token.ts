import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Per-order browser capability token for the GA4 purchase decision / claim.
 *
 * Why it exists: the confirmation page has no authorisation of its own — it
 * reads the order id from its URL and calls the public `payment.verify`. The
 * order id is also the GA4 / Meta `transaction_id`, so it travels to third
 * parties. Knowing it must not be enough to claim, acknowledge or observe an
 * order's purchase. The token is:
 *
 *   - 24 random bytes (base64url), created in order.create's transaction;
 *   - returned ONCE, in the order.create response, to the checkout that
 *     placed the order, which keeps it next to the order's other per-tab
 *     confirmation state (frontend/tracking/ga4-purchase-token.ts);
 *   - stored only as its SHA-256 (ga4_purchase_context.browser_token_hash);
 *   - never logged, never sent to GA4 / Meta, never put in a URL.
 */

const TOKEN_BYTES = 24;
/** base64url of 24 bytes = 32 chars. */
export const BROWSER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

export function createBrowserToken(): { token: string; hash: string } {
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  return { token, hash: hashBrowserToken(token) };
}

export function hashBrowserToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time check of a presented token against the stored hash. */
export function browserTokenMatches(presented: string | null | undefined, storedHash: string | null | undefined): boolean {
  if (!presented || !storedHash || !BROWSER_TOKEN_PATTERN.test(presented)) return false;
  const a = Buffer.from(hashBrowserToken(presented), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}
