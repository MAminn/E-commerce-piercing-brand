/**
 * GA4 attribution identifiers and the consent snapshot, read from the
 * shopper's first-party cookies on the `order.create` request.
 *
 * Pure and strict: a value is kept only if it has the exact shape gtag.js
 * writes. Anything else is NULL — never repaired, guessed or generated.
 */

const DIGITS = /^\d{1,20}$/;

export interface Ga4Identifiers {
  /** "<random>.<first-visit-seconds>" — the GA4 client_id. */
  clientId: string | null;
  /** GA4 session id (seconds since epoch, as gtag writes it). */
  sessionId: string | null;
  sessionNumber: number | null;
}

export interface ConsentSnapshot {
  /** null = no decision recorded (no cookie, implied default, expired). */
  analytics: boolean | null;
  marketing: boolean | null;
}

/** The cookies the order request may carry that matter here. */
export interface Ga4CookieInput {
  [name: string]: string | undefined;
}

/** Only `_ga`, `_ga_<container>` and `_tracking_consent` — nothing else is kept. */
export function pickGa4PurchaseCookies(cookies: Record<string, string | undefined> | undefined | null): Ga4CookieInput {
  const out: Ga4CookieInput = {};
  if (!cookies) return out;
  for (const [name, value] of Object.entries(cookies)) {
    if (typeof value !== "string") continue;
    if (name === "_ga" || name === "_tracking_consent" || /^_ga_[A-Z0-9]{4,20}$/i.test(name)) {
      out[name] = value;
    }
  }
  return out;
}

/** `_ga` = "GA1.<n>.<random>.<seconds>" → "<random>.<seconds>". */
export function parseGaClientId(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const parts = raw.trim().split(".");
  if (parts.length !== 4) return null;
  const [version, , random, seconds] = parts;
  if (!version?.startsWith("GA1") || !random || !seconds) return null;
  if (!DIGITS.test(random) || !DIGITS.test(seconds)) return null;
  return `${random}.${seconds}`;
}

/**
 * `_ga_<container>` session cookie, both formats gtag.js writes:
 *   GS1.1.<session_id>.<session_number>.<engaged>.<last_hit>.…
 *   GS2.1.s<session_id>$o<session_number>$g…$t…$j…
 */
export function parseGaSessionCookie(raw: string | undefined | null): { sessionId: string; sessionNumber: number | null } | null {
  if (!raw) return null;
  const value = raw.trim();
  if (value.startsWith("GS1.")) {
    const parts = value.split(".");
    const sessionId = parts[2];
    if (!sessionId || !DIGITS.test(sessionId)) return null;
    const n = parts[3];
    return { sessionId, sessionNumber: n && DIGITS.test(n) ? Number(n) : null };
  }
  if (value.startsWith("GS2.")) {
    const body = value.split(".").slice(2).join(".");
    let sessionId: string | null = null;
    let sessionNumber: number | null = null;
    for (const token of body.split("$")) {
      const key = token.charAt(0);
      const v = token.slice(1);
      if (key === "s" && DIGITS.test(v)) sessionId = v;
      if (key === "o" && DIGITS.test(v)) sessionNumber = Number(v);
    }
    return sessionId ? { sessionId, sessionNumber } : null;
  }
  return null;
}

/** "G-ABC123XYZ" → "_ga_ABC123XYZ" (the session cookie gtag.js writes for it). */
export function gaSessionCookieName(measurementId: string | null | undefined): string | null {
  if (!measurementId) return null;
  const m = /^G-([A-Z0-9]{4,20})$/i.exec(measurementId.trim());
  return m ? `_ga_${m[1]}` : null;
}

export function readGa4Identifiers(cookies: Ga4CookieInput, measurementId: string | null | undefined): Ga4Identifiers {
  const clientId = parseGaClientId(cookies._ga);
  const sessionCookie = gaSessionCookieName(measurementId);
  const session = sessionCookie ? parseGaSessionCookie(cookies[sessionCookie]) : null;
  return {
    clientId,
    // A session without its client is meaningless to GA4 — keep neither.
    sessionId: clientId ? (session?.sessionId ?? null) : null,
    sessionNumber: clientId ? (session?.sessionNumber ?? null) : null,
  };
}

// ─── Identity from every source (0075) ──────────────────────────────────────

/** Where a stored client id came from, in priority order. */
export type ClientIdSource = "ga_cookie" | "gtag" | "continuity";
export type SessionIdSource = "ga_session_cookie" | "gtag";

/**
 * What checkout read in the browser just before placing the order
 * (frontend/tracking/ga4-identity.ts). Untrusted input: every value is
 * re-validated here and dropped unless it has gtag.js's exact shape.
 */
export interface BrowserGa4Identity {
  /** gtag('get', <measurement id>, 'client_id') */
  gtagClientId?: string | null;
  /** gtag('get', <measurement id>, 'session_id') */
  gtagSessionId?: string | null;
  /** localStorage "perce_ga_cid" (GA4_CLIENT_ID_CONTINUITY copy of `_ga`). */
  continuityClientId?: string | null;
}

export interface ResolvedGa4Identity extends Ga4Identifiers {
  clientIdSource: ClientIdSource | null;
  sessionIdSource: SessionIdSource | null;
}

/** GA4 client id as gtag.js returns it: "<random>.<first-visit-seconds>". */
export function normalizeClientId(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const v = String(raw).trim();
  return /^\d{1,20}\.\d{1,20}$/.test(v) ? v : null;
}

/** GA4 session id as gtag.js returns it: the session start in seconds. */
export function normalizeSessionId(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const v = String(raw).trim();
  return /^\d{1,20}$/.test(v) ? v : null;
}

/**
 * Client id priority: 1. the `_ga` cookie on the order request, 2. the id
 * gtag reported at checkout, 3. the "perce_ga_cid" continuity copy.
 *
 * The session id is kept only when it provably belongs to the chosen client
 * id — never mixed across sources, never guessed:
 *   - from `_ga_<id>` when the client id came from the `_ga` cookie (gtag
 *     writes the two together), otherwise
 *   - from gtag when gtag's own client id equals the chosen client id.
 * Nothing is generated: no valid source → all NULL.
 */
export function resolveGa4Identity(
  cookies: Ga4CookieInput,
  measurementId: string | null | undefined,
  browser: BrowserGa4Identity | null | undefined,
): ResolvedGa4Identity {
  const cookieClient = parseGaClientId(cookies._ga);
  const gtagClient = normalizeClientId(browser?.gtagClientId);
  const continuityClient = normalizeClientId(browser?.continuityClientId);
  const gtagSession = normalizeSessionId(browser?.gtagSessionId);

  let clientId: string | null = null;
  let clientIdSource: ClientIdSource | null = null;
  if (cookieClient) {
    clientId = cookieClient;
    clientIdSource = "ga_cookie";
  } else if (gtagClient) {
    clientId = gtagClient;
    clientIdSource = "gtag";
  } else if (continuityClient) {
    clientId = continuityClient;
    clientIdSource = "continuity";
  }
  if (!clientId) {
    return { clientId: null, sessionId: null, sessionNumber: null, clientIdSource: null, sessionIdSource: null };
  }

  if (clientIdSource === "ga_cookie") {
    const sessionCookie = gaSessionCookieName(measurementId);
    const session = sessionCookie ? parseGaSessionCookie(cookies[sessionCookie]) : null;
    if (session) {
      return { clientId, sessionId: session.sessionId, sessionNumber: session.sessionNumber, clientIdSource, sessionIdSource: "ga_session_cookie" };
    }
  }
  if (gtagSession && gtagClient === clientId) {
    return { clientId, sessionId: gtagSession, sessionNumber: null, clientIdSource, sessionIdSource: "gtag" };
  }
  return { clientId, sessionId: null, sessionNumber: null, clientIdSource, sessionIdSource: null };
}

/**
 * `_tracking_consent` (frontend/contexts/ConsentContext.tsx →
 * serializeConsentCookie): {"g":1,"a":1,"m":0,"mt":"banner","ex":<ms>}.
 * Only an explicit, unexpired decision (g=1) counts; everything else is null.
 */
export function readConsentSnapshot(cookies: Ga4CookieInput, now: Date = new Date()): ConsentSnapshot {
  const unknown: ConsentSnapshot = { analytics: null, marketing: null };
  const raw = cookies._tracking_consent;
  if (!raw) return unknown;
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {
    /* not encoded */
  }
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    if (data.g !== 1) return unknown;
    if (typeof data.ex === "number" && data.ex < now.getTime()) return unknown;
    return { analytics: data.a === 1, marketing: data.m === 1 };
  } catch {
    return unknown;
  }
}
