import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { DatabaseClient } from "#root/shared/database/drizzle/db";
import { lastActivationGuard, PAYABLE_UNPAID_ONLINE_WITHOUT_TOKEN, type ActivationGuard } from "./readiness";
import {
  effectiveGa4PurchaseOwner,
  effectiveGa4PurchaseOwnerSince,
  readGa4PurchaseOwner,
  GA4_CONSENT_MECHANISM_AVAILABLE,
  ga4ServerModeBlockers,
  ga4ServerReadinessSnapshot,
} from "#root/shared/config/ga4-purchase-owner";

/**
 * Admin diagnostics for the server-owned GA4 purchase. Order ids and numbers
 * only — no customer name, email, phone or address, and no payload.
 *
 * - status / held_reason counts (missing_client_id, consent_not_granted …)
 * - attribution coverage: orders captured without a GA4 client id / session
 * - gap: orders that look like purchases but have no outbox row although
 *   they were placed after the gap baseline (an enqueue that failed, or a
 *   path that is not wired) — these are NOT re-sent automatically. Baseline
 *   = the earlier of the first outbox row and the moment this process
 *   started the current shadow/server mode (restart caveat: README.md)
 * - shadow coverage: shadow candidates with vs without a browser purchase
 *   beacon (tracking_event `purchase-<order id>`) — the orders the browser
 *   missed are what server mode would recover
 */
export interface Ga4PurchaseDiagnostics {
  requestedOwner: string;
  effectiveOwner: string;
  windowDays: number;
  byStatus: Array<{ mode: string; status: string; heldReason: string | null; count: number }>;
  attribution: { captured: number; missingClientId: number; missingSessionId: number; consentUnknown: number };
  oldestPendingMinutes: number | null;
  ambiguousRows: number;
  gapOrders: Array<{ orderId: string; orderNumber: number; paymentMethod: string; paymentStatus: string }>;
  shadowCoverage: { candidates: number; withBrowserBeacon: number; withoutBrowserBeacon: number };
  /**
   * Post-0075 rows by (mode, owner, reason). In mode `shadow` the owner is
   * PROSPECTIVE (what server mode would have decided); nothing acted on it.
   * Columns, in increasing strength of evidence — none of them is GA4 receipt:
   *   confirmationSeen  — a confirmation page asked about the order
   *   observedClaims / observedDispatches — shadow, OBSERVED ONLY
   *   claims            — enforceable browser claims taken
   *   dispatchAcks      — gtag event_callback fired after a claim
   *   sentByServer      — GA4 Measurement Protocol answered 2xx
   * GA4 receipt is only established by transaction-id reconciliation in GA4.
   */
  ownership: Array<{
    mode: string;
    owner: string;
    reason: string;
    rows: number;
    confirmationSeen: number;
    observedClaims: number;
    observedDispatches: number;
    claims: number;
    dispatchAcks: number;
    /** Claimed > 10 min ago, no acknowledgement: possibly lost (crash between claim and gtag, tab closed). */
    claimedNotDispatched: number;
    /** Acknowledged ≥ 2 s after the claim: probably gtag's event_timeout, not a confirmed hand-off. */
    slowAcks: number;
    /** browser_fallback (server era) still unclaimed after 1 h: the page never claimed it. */
    fallbackUnclaimed1h: number;
    sentByServer: number;
    held: number;
    failed: number;
    pendingOrSending: number;
  }>;
  /** Rows written before 0075 (no owner): never claimed, sent or rewritten. */
  historicalRows: number;
  /** Where the stored GA4 ids came from (context rows captured in the window). */
  identifiers: Array<{ capturedMode: string | null; clientIdSource: string | null; sessionIdSource: string | null; count: number }>;
  /**
   * Server-owned rows a page took over through a browser / shadow instance
   * (D6: a rollback OR an old instance during a rolling deployment — the
   * row cannot tell which), by the granting instance's mode.
   */
  serverRowTakeovers: Array<{ grantedByMode: string | null; claimed: number; acknowledged: number }>;
  /**
   * D1 — the confirmation page's decision request. Server side: authorised
   * requests and the last reason. Client side: the page's own report
   * (round trip, outcome incl. timeouts / failures, and what it then did).
   */
  decisions: {
    ordersWithToken: number;
    ordersAskedServerSide: number;
    clientReports: number;
    byClientOutcome: Array<{ outcome: string; action: string | null; count: number; p50Ms: number | null; p95Ms: number | null }>;
    timeoutRate: number | null;
    failureRate: number | null;
    byServerReason: Array<{ reason: string; count: number }>;
  };
  /**
   * D3 — server-owned rows not (yet) sent. While the worker runs
   * (`workerRunning`) these are normally in flight; after a rollback they
   * are STRANDED: nothing sends them until re-activation.
   */
  strandedServerRows: {
    workerRunning: boolean;
    total: number;
    byStatus: Array<{
      status: string;
      reason: string | null;
      count: number;
      oldestAgeMinutes: number | null;
      newestAgeMinutes: number | null;
      maxAttempts: number;
    }>;
    /** Would be sent on re-activation: pending, never ambiguous, inside GA4's 72 h window. */
    replayEligible: number;
    /** Older than GA4's window: can never be delivered by the server. */
    expired72h: number;
    /** An attempt's outcome is unknown: never handed to a browser, never retried by anyone but the worker. */
    ambiguousNeverBrowser: number;
    /** A confirmation page could still take it over (non-server instance only). */
    takeoverEligible: number;
  };
  /** D4 — the consent policy both paths apply, and its prospective impact. */
  consent: {
    required: boolean | null;
    category: string | null;
    mechanismAvailable: boolean;
    /** What server mode would do right now with this policy. */
    serverModeWouldRunAs: string;
    prospectiveRows: number;
    prospectiveConsentHeld: number;
    prospectiveConsentHeldPct: number | null;
  };
  /** D2 / D4 — the boot activation guard and the live blocker count. */
  activation: {
    bootGuard: ActivationGuard | null;
    /**
     * N1 — whether server mode could deliver with the GA4 row as it is NOW
     * (read for this call). Empty `blockersNow` = server mode would run as
     * server. Never contains the secret.
     */
    serverReadinessNow: {
      blockersNow: string[];
      ga4Config: { present: boolean; enabled: boolean | null; measurementIdValid: boolean | null; apiSecretPresent: boolean | null };
      /** The last verification this process made (boot, worker tick, enqueue, decision). */
      lastRuntimeCheck: { blockers: string[] | null; at: string | null };
    };
    unpaidOnlineWithoutTokenNow: number;
    /** Paid in server mode as browser_fallback without a token: held, unclaimable. */
    heldNoBrowserToken: number;
  };
  /**
   * D5 — first 16 hex of SHA-256 of the stored Measurement Protocol API
   * secret (never the secret). Compare it with the same hash of the GA4
   * data stream's secret, computed locally.
   */
  apiSecretFingerprint: string | null;
  recentProblems: Array<{
    orderId: string;
    orderNumber: number | null;
    status: string;
    heldReason: string | null;
    lastError: string | null;
    attempts: number;
    ambiguousAttempts: number;
    eligibleAt: string;
  }>;
}

const rowsOf = <T>(r: unknown): T[] => (r as { rows: T[] }).rows;

export async function getGa4PurchaseDiagnostics(
  db: Pick<DatabaseClient, "execute">,
  windowDays = 7,
  opts: { modeSince?: Date | null } = {},
): Promise<Ga4PurchaseDiagnostics> {
  const days = Math.min(Math.max(Math.trunc(windowDays), 1), 90);
  const since = sql`now() - make_interval(days => ${days})`;
  // Gap baseline: the earlier of the first outbox row ever written and the
  // moment this process started the current shadow/server mode. Orders
  // older than that were never meant to have a row (no backfill). Before,
  // an EMPTY outbox made min(created_at) NULL, GREATEST ignored it, and every
  // order of the window was listed as a gap. In-memory: see the restart
  // caveat in README.md.
  const modeSince = (opts.modeSince !== undefined ? opts.modeSince : effectiveGa4PurchaseOwnerSince()) ?? new Date();
  const gapStart = sql`greatest(${since}, least((SELECT min(created_at) FROM ga4_purchase_outbox), ${modeSince.toISOString()}::timestamptz))`;

  const byStatus = rowsOf<{ mode: string; status: string; held_reason: string | null; count: string }>(
    await db.execute(sql`
      SELECT mode, status, held_reason, count(*)::text AS count
      FROM ga4_purchase_outbox WHERE created_at >= ${since}
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`),
  );
  const [attr] = rowsOf<Record<string, string>>(
    await db.execute(sql`
      SELECT count(*)::text AS captured,
             count(*) FILTER (WHERE ga_client_id IS NULL)::text AS missing_client,
             count(*) FILTER (WHERE ga_session_id IS NULL)::text AS missing_session,
             count(*) FILTER (WHERE consent_analytics IS NULL)::text AS consent_unknown
      FROM ga4_purchase_context WHERE captured_at >= ${since}`),
  );
  const [pending] = rowsOf<{ minutes: string | null; ambiguous: string }>(
    await db.execute(sql`
      SELECT (extract(epoch FROM now() - min(next_attempt_at)) / 60)::int::text AS minutes,
             (SELECT count(*) FROM ga4_purchase_outbox WHERE ambiguous_attempts > 0 AND created_at >= ${since})::text AS ambiguous
      FROM ga4_purchase_outbox WHERE status IN ('pending', 'sending')`),
  );
  // In browser mode no outbox row is expected, so no order is a gap.
  const gaps = effectiveGa4PurchaseOwner() === "browser" ? [] : rowsOf<{ id: string; order_number: number; payment_method: string; payment_status: string }>(
    await db.execute(sql`
      SELECT o.id, o.order_number, o.payment_method, o.payment_status
      FROM "order" o
      WHERE o.created_at >= ${gapStart}
        AND o.status <> 'cancelled'
        AND ((o.payment_method = 'cod' AND o.payment_status = 'not_required')
             OR (o.payment_method <> 'cod' AND o.payment_status = 'paid'))
        AND NOT EXISTS (SELECT 1 FROM ga4_purchase_outbox x WHERE x.order_id = o.id)
      ORDER BY o.created_at DESC LIMIT 50`),
  );
  const [shadow] = rowsOf<Record<string, string>>(
    await db.execute(sql`
      SELECT count(*)::text AS candidates,
             count(te.id)::text AS with_beacon
      FROM ga4_purchase_outbox x
      LEFT JOIN LATERAL (
        SELECT t.id FROM tracking_event t WHERE t.event_id = 'purchase-' || x.order_id::text LIMIT 1
      ) te ON true
      WHERE x.status = 'shadow' AND x.created_at >= ${since}`),
  );
  const problems = rowsOf<{
    order_id: string; order_number: number | null; status: string; held_reason: string | null;
    last_error: string | null; attempts: number; ambiguous_attempts: number; eligible_at: Date | string;
  }>(
    await db.execute(sql`
      SELECT x.order_id, o.order_number, x.status, x.held_reason, x.last_error, x.attempts,
             x.ambiguous_attempts, x.eligible_at
      FROM ga4_purchase_outbox x LEFT JOIN "order" o ON o.id = x.order_id
      WHERE x.created_at >= ${since}
        AND (x.status IN ('failed', 'held') OR x.ambiguous_attempts > 0 OR (x.status = 'pending' AND x.attempts > 0))
      ORDER BY x.updated_at DESC LIMIT 50`),
  );

  const ownership = rowsOf<Record<string, string>>(
    await db.execute(sql`
      SELECT mode, purchase_owner AS owner, owner_reason AS reason,
             count(*)::text AS rows,
             count(*) FILTER (WHERE confirmation_seen_at IS NOT NULL)::text AS seen,
             count(*) FILTER (WHERE observed_claim_at IS NOT NULL)::text AS observed_claims,
             count(*) FILTER (WHERE observed_dispatched_at IS NOT NULL)::text AS observed_dispatches,
             count(*) FILTER (WHERE browser_claimed_at IS NOT NULL)::text AS claims,
             count(*) FILTER (WHERE browser_dispatched_at IS NOT NULL)::text AS acks,
             count(*) FILTER (WHERE browser_claimed_at IS NOT NULL AND browser_dispatched_at IS NULL
                                AND browser_claimed_at < now() - interval '10 minutes')::text AS claimed_not_dispatched,
             count(*) FILTER (WHERE browser_dispatch_ms >= 2000)::text AS slow_acks,
             count(*) FILTER (WHERE status = 'browser_fallback' AND eligible_at < now() - interval '1 hour')::text AS fallback_unclaimed,
             count(*) FILTER (WHERE status = 'sent')::text AS sent,
             count(*) FILTER (WHERE status = 'held')::text AS held,
             count(*) FILTER (WHERE status = 'failed')::text AS failed,
             count(*) FILTER (WHERE status IN ('pending', 'sending'))::text AS pending
      FROM ga4_purchase_outbox
      WHERE created_at >= ${since} AND purchase_owner IS NOT NULL
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`),
  );
  const [historical] = rowsOf<{ count: string }>(
    await db.execute(sql`SELECT count(*)::text AS count FROM ga4_purchase_outbox WHERE created_at >= ${since} AND purchase_owner IS NULL`),
  );
  const identifiers = rowsOf<{ captured_mode: string | null; client_id_source: string | null; session_id_source: string | null; count: string }>(
    await db.execute(sql`
      SELECT captured_mode, client_id_source, session_id_source, count(*)::text AS count
      FROM ga4_purchase_context WHERE captured_at >= ${since} AND browser_token_hash IS NOT NULL
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`),
  );
  const takeovers = rowsOf<{ mode: string | null; claimed: string; acked: string }>(
    await db.execute(sql`
      SELECT browser_claim_mode AS mode, count(*)::text AS claimed, count(browser_dispatched_at)::text AS acked
      FROM ga4_purchase_outbox
      WHERE created_at >= ${since} AND browser_claim_kind = 'server_row_takeover'
      GROUP BY 1 ORDER BY 1`),
  );
  const [dec] = rowsOf<Record<string, string | null>>(
    await db.execute(sql`
      SELECT count(*)::text AS with_token,
             count(*) FILTER (WHERE decision_requests > 0)::text AS asked,
             count(decision_client_outcome)::text AS reports,
             count(*) FILTER (WHERE decision_client_outcome = 'timeout')::text AS timeouts,
             count(*) FILTER (WHERE decision_client_outcome = 'error')::text AS errors
      FROM ga4_purchase_context WHERE captured_at >= ${since} AND browser_token_hash IS NOT NULL`),
  );
  const decOutcomes = rowsOf<{ outcome: string; action: string | null; count: string; p50: string | null; p95: string | null }>(
    await db.execute(sql`
      SELECT decision_client_outcome AS outcome, decision_client_action AS action, count(*)::text AS count,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY decision_client_ms)::int::text AS p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY decision_client_ms)::int::text AS p95
      FROM ga4_purchase_context
      WHERE captured_at >= ${since} AND decision_client_outcome IS NOT NULL
      GROUP BY 1, 2 ORDER BY 1, 2`),
  );
  const decReasons = rowsOf<{ reason: string; count: string }>(
    await db.execute(sql`
      SELECT decision_last_reason AS reason, count(*)::text AS count
      FROM ga4_purchase_context
      WHERE captured_at >= ${since} AND decision_last_reason IS NOT NULL
      GROUP BY 1 ORDER BY 2 DESC`),
  );
  // Stranded: no window — an old unsent row is exactly what this must show.
  const stranded = rowsOf<{ status: string; reason: string | null; count: string; oldest: string | null; newest: string | null; max_attempts: string }>(
    await db.execute(sql`
      SELECT status,
             coalesce(held_reason, CASE WHEN status = 'failed' THEN split_part(coalesce(last_error, ''), ':', 1) END) AS reason,
             count(*)::text AS count,
             (extract(epoch FROM now() - min(eligible_at)) / 60)::int::text AS oldest,
             (extract(epoch FROM now() - max(eligible_at)) / 60)::int::text AS newest,
             max(attempts)::text AS max_attempts
      FROM ga4_purchase_outbox
      WHERE mode = 'server' AND purchase_owner = 'server' AND status IN ('pending', 'sending', 'held', 'failed')
      GROUP BY 1, 2 ORDER BY 1, 2`),
  );
  const [strandedFlags] = rowsOf<Record<string, string>>(
    await db.execute(sql`
      SELECT count(*) FILTER (WHERE status = 'pending' AND ambiguous_attempts = 0 AND eligible_at > now() - interval '71 hours')::text AS replay,
             count(*) FILTER (WHERE eligible_at <= now() - interval '71 hours')::text AS expired,
             count(*) FILTER (WHERE ambiguous_attempts > 0 OR status = 'sending')::text AS ambiguous,
             count(*) FILTER (WHERE status IN ('pending', 'failed') AND ambiguous_attempts = 0 AND browser_claim_id IS NULL
                                AND owner_reason IS DISTINCT FROM 'consent_held')::text AS takeover
      FROM ga4_purchase_outbox
      WHERE mode = 'server' AND purchase_owner = 'server' AND status IN ('pending', 'sending', 'held', 'failed')`),
  );
  // Best-effort: a diagnostics read must never fail as a whole because one
  // section cannot be read (the consent / fingerprint fields are then null).
  type PixelRow = {
    consent_required: boolean;
    consent_category: string | null;
    access_token: string | null;
    enabled: boolean;
    pixel_id: string | null;
  };
  let pixel: PixelRow | undefined;
  let pixelReadFailed = false;
  try {
    [pixel] = rowsOf<PixelRow>(
      await db.execute(
        sql`SELECT consent_required, consent_category, access_token, enabled, pixel_id FROM pixel_config WHERE platform = 'google_ga4' LIMIT 1`,
      ),
    );
  } catch {
    pixel = undefined;
    pixelReadFailed = true;
  }
  const readinessInput = pixel
    ? {
        enabled: pixel.enabled === true,
        measurementId: pixel.pixel_id,
        apiSecretPresent: Boolean(pixel.access_token?.trim()),
        consentRequired: pixel.consent_required === true,
      }
    : null;
  const blockersNow: string[] = pixelReadFailed ? ["ga4_config_check_failed"] : ga4ServerModeBlockers(readinessInput);
  const snapshot = ga4ServerReadinessSnapshot();
  const [prospective] = rowsOf<{ rows: string; held: string }>(
    await db.execute(sql`
      SELECT count(*)::text AS rows, count(*) FILTER (WHERE owner_reason = 'consent_held')::text AS held
      FROM ga4_purchase_outbox WHERE created_at >= ${since} AND mode = 'shadow' AND purchase_owner IS NOT NULL`),
  );
  const [unpaidNow] = rowsOf<{ n: number }>(await db.execute(PAYABLE_UNPAID_ONLINE_WITHOUT_TOKEN));
  const [noToken] = rowsOf<{ n: string }>(
    await db.execute(sql`SELECT count(*)::text AS n FROM ga4_purchase_outbox WHERE held_reason = 'no_browser_token'`),
  );

  const n = (v: string | null | undefined) => Number(v ?? 0);
  const candidates = n(shadow?.candidates);
  const withBeacon = n(shadow?.with_beacon);
  return {
    requestedOwner: readGa4PurchaseOwner(),
    effectiveOwner: effectiveGa4PurchaseOwner(),
    windowDays: days,
    byStatus: byStatus.map((r) => ({ mode: r.mode, status: r.status, heldReason: r.held_reason, count: n(r.count) })),
    attribution: {
      captured: n(attr?.captured),
      missingClientId: n(attr?.missing_client),
      missingSessionId: n(attr?.missing_session),
      consentUnknown: n(attr?.consent_unknown),
    },
    oldestPendingMinutes: pending?.minutes == null ? null : Number(pending.minutes),
    ambiguousRows: n(pending?.ambiguous),
    gapOrders: gaps.map((g) => ({ orderId: g.id, orderNumber: g.order_number, paymentMethod: g.payment_method, paymentStatus: g.payment_status })),
    shadowCoverage: { candidates, withBrowserBeacon: withBeacon, withoutBrowserBeacon: candidates - withBeacon },
    ownership: ownership.map((r) => ({
      mode: r.mode ?? "",
      owner: r.owner ?? "",
      reason: r.reason ?? "",
      rows: n(r.rows),
      confirmationSeen: n(r.seen),
      observedClaims: n(r.observed_claims),
      observedDispatches: n(r.observed_dispatches),
      claims: n(r.claims),
      dispatchAcks: n(r.acks),
      claimedNotDispatched: n(r.claimed_not_dispatched),
      slowAcks: n(r.slow_acks),
      fallbackUnclaimed1h: n(r.fallback_unclaimed),
      sentByServer: n(r.sent),
      held: n(r.held),
      failed: n(r.failed),
      pendingOrSending: n(r.pending),
    })),
    historicalRows: n(historical?.count),
    identifiers: identifiers.map((r) => ({
      capturedMode: r.captured_mode,
      clientIdSource: r.client_id_source,
      sessionIdSource: r.session_id_source,
      count: n(r.count),
    })),
    serverRowTakeovers: takeovers.map((t) => ({ grantedByMode: t.mode, claimed: n(t.claimed), acknowledged: n(t.acked) })),
    decisions: {
      ordersWithToken: n(dec?.with_token),
      ordersAskedServerSide: n(dec?.asked),
      clientReports: n(dec?.reports),
      byClientOutcome: decOutcomes.map((d) => ({
        outcome: d.outcome,
        action: d.action,
        count: n(d.count),
        p50Ms: d.p50 == null ? null : Number(d.p50),
        p95Ms: d.p95 == null ? null : Number(d.p95),
      })),
      timeoutRate: n(dec?.reports) > 0 ? n(dec?.timeouts) / n(dec?.reports) : null,
      failureRate: n(dec?.reports) > 0 ? n(dec?.errors) / n(dec?.reports) : null,
      byServerReason: decReasons.map((r) => ({ reason: r.reason, count: n(r.count) })),
    },
    strandedServerRows: {
      workerRunning: effectiveGa4PurchaseOwner() === "server",
      total: stranded.reduce((a, r) => a + n(r.count), 0),
      byStatus: stranded.map((r) => ({
        status: r.status,
        reason: r.reason || null,
        count: n(r.count),
        oldestAgeMinutes: r.oldest == null ? null : Number(r.oldest),
        newestAgeMinutes: r.newest == null ? null : Number(r.newest),
        maxAttempts: n(r.max_attempts),
      })),
      replayEligible: n(strandedFlags?.replay),
      expired72h: n(strandedFlags?.expired),
      ambiguousNeverBrowser: n(strandedFlags?.ambiguous),
      takeoverEligible: n(strandedFlags?.takeover),
    },
    consent: {
      required: pixel ? pixel.consent_required : null,
      category: pixel?.consent_category ?? null,
      mechanismAvailable: GA4_CONSENT_MECHANISM_AVAILABLE,
      serverModeWouldRunAs: blockersNow.length === 0 ? "server" : "shadow",
      prospectiveRows: n(prospective?.rows),
      prospectiveConsentHeld: n(prospective?.held),
      prospectiveConsentHeldPct: n(prospective?.rows) > 0 ? Math.round((1000 * n(prospective?.held)) / n(prospective?.rows)) / 10 : null,
    },
    activation: {
      bootGuard: lastActivationGuard(),
      serverReadinessNow: {
        blockersNow,
        ga4Config: readinessInput
          ? {
              present: true,
              enabled: readinessInput.enabled,
              measurementIdValid: !blockersNow.includes("ga4_measurement_id_invalid"),
              apiSecretPresent: readinessInput.apiSecretPresent,
            }
          : { present: false, enabled: null, measurementIdValid: null, apiSecretPresent: null },
        lastRuntimeCheck: { blockers: snapshot.blockers, at: snapshot.at ? snapshot.at.toISOString() : null },
      },
      unpaidOnlineWithoutTokenNow: Number(unpaidNow?.n ?? 0),
      heldNoBrowserToken: n(noToken?.n),
    },
    apiSecretFingerprint: pixel?.access_token?.trim()
      ? createHash("sha256").update(pixel.access_token.trim(), "utf8").digest("hex").slice(0, 16)
      : null,
    recentProblems: problems.map((p) => ({
      orderId: p.order_id,
      orderNumber: p.order_number,
      status: p.status,
      heldReason: p.held_reason,
      lastError: p.last_error,
      attempts: p.attempts,
      ambiguousAttempts: p.ambiguous_attempts,
      eligibleAt: new Date(p.eligible_at).toISOString(),
    })),
  };
}
