import pg from "pg";
import { sql, type SQL } from "drizzle-orm";
import type { DatabaseClient } from "#root/shared/database/drizzle/db";
import type { AbsTrackingConfig } from "#root/shared/config/abs-tracking";
import type { ListChangedShipmentsInput } from "#root/backend/shipping-tracking/abs/client";
import { liveAppliedToday, liveConfigOf, loadHumanUnlinked, loadOrderSideFacts } from "#root/backend/shipping-tracking/abs/live";
import { historyCheck, preCheck, type LiveFacts, type LiveVerdict } from "#root/backend/shipping-tracking/abs/live-rules";
import { expectedCodFor } from "#root/backend/shipping-tracking/abs/matcher";
import { parseMoney } from "#root/backend/shipping-tracking/abs/normalize";
import type { HistoryEvent, ParsedBulk, ParsedListPage } from "#root/backend/shipping-tracking/abs/parse";
import { redact } from "#root/backend/shipping-tracking/abs/redact";
import { decide, decisionDedupeKey } from "#root/backend/shipping-tracking/abs/rules";
import { REFRESH_TERMINAL_STATUSES, shipmentFingerprint } from "#root/backend/shipping-tracking/abs/store";
import type { CanonicalStatus, NormalizedShipment, WebsiteOrderStatus } from "#root/backend/shipping-tracking/abs/types";
import { BULK_REFRESH_MAX_PER_TICK, REFRESH_LOOKBACK_DAYS, REFRESH_MARGIN_MS } from "#root/backend/shipping-tracking/abs/worker";

/**
 * What the FIRST refresh pass (worker step 4b) would do, without doing it.
 *
 * READ-ONLY: SELECTs only, on a connection the CLI opens with
 * default_transaction_read_only=on (Postgres itself refuses any write); no
 * advisory lock, no abs_* row, no order change. ABS: the same read-only,
 * allow-listed client as the poller (POST /shipments/list, optionally
 * POST /tracking/bulk and GET /tracking/:awb/history).
 *
 * For every OPEN shipment (status not DELIVERED / RETURNED_TO_SHIPPER /
 * CANCELED) created in the last REFRESH_LOOKBACK_DAYS: stored status vs the
 * status the sweep would store, the decision the rule engine would record,
 * and whether live mode would mark the order Delivered — the same rules
 * (decide, preCheck, historyCheck) with the same facts the live writer reads.
 * The first sighting of DELIVERED always waits the settle window, so
 * "would auto-deliver" means: on a tick at least ABS_LIVE_SETTLE_MINUTES after
 * the first sweep (history is checked as of then), within the per-tick and
 * daily caps. No phones, names or full AWBs in the report.
 */

type Q = Pick<DatabaseClient, "execute">;

/** A pg Pool whose every transaction is read-only (Postgres refuses writes with SQLSTATE 25006). */
export function readOnlyPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, max: 2, options: "-c default_transaction_read_only=on -c statement_timeout=60000" });
}
const rows = async <T>(q: Q, query: SQL): Promise<T[]> => ((await q.execute(query)) as unknown as { rows: T[] }).rows;
const toDate = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v)));
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
/** Same per-tick budget as the live pass. */
export const DRY_RUN_HISTORY_CALLS = 25;

export interface DryRunSource {
  listChangedShipments(input: ListChangedShipmentsInput): Promise<ParsedListPage>;
  bulkTrack?(awbs: string[]): Promise<ParsedBulk>;
  getHistory?(awb: string): Promise<HistoryEvent[]>;
}

export interface DryRunDeps {
  db: Q;
  source: DryRunSource;
  config: AbsTrackingConfig;
  now?: Date;
  /** Sweep page cap (the worker uses 20; default here 50 so the report is complete). */
  maxPages?: number;
  /** Also ask /tracking/bulk for what the sweep did not return (verifies that endpoint's shape). */
  useBulk?: boolean;
  /** Also run the fresh-history check for up to 25 would-deliver orders. */
  checkHistory?: boolean;
}

export type LiveOutcomeKind = "would_auto_deliver" | "would_be_ready_for_approval" | "blocked" | "not_proposed";

export interface DryRunRow {
  orderNumber: number | null;
  awbLast4: string;
  storedStatus: string;
  absStatus: string | null;
  /** Where the ABS status came from. */
  via: "list" | "bulk" | null;
  changed: boolean;
  websiteStatus: string | null;
  decision: string | null;
  reason: string | null;
  live: LiveOutcomeKind | null;
  liveReason: string | null;
}

export interface DryRunReport {
  generatedAt: string;
  lookbackDays: number;
  live: { requireApproval: boolean; settleMinutes: number; maxPerTick: number; dailyCap: number; appliedToday: number };
  counts: {
    openTotal: number;
    openInLookback: number;
    openOlderThanLookback: number;
    sweepPages: number;
    sweepRowsRead: number;
    sweepComplete: boolean;
    returnedBySweep: number;
    notReturnedBySweep: number;
    bulkAsked: number;
    bulkFound: number;
    bulkNotFound: number;
    unchanged: number;
    changed: number;
    /** "NEW → DELIVERED": n */
    transitions: Record<string, number>;
    /** Decisions for the changed shipments: "would_mark_delivered / delivered_amount_ok": n */
    decisions: Record<string, number>;
    alreadyDeliveredOnWebsite: number;
    wouldAutoDeliver: number;
    wouldBeReadyForApproval: number;
    /** Proposed Delivered but a live rule says no: reason → n */
    blockedByReason: Record<string, number>;
    /** Ticks needed at ABS_LIVE_MAX_PER_TICK; capped by what is left of today's ABS_LIVE_DAILY_CAP. */
    ticksToApply: number;
    leftUnderTodaysCap: number;
  };
  wouldAutoDeliverOrders: number[];
  alreadyDeliveredOrders: number[];
  bulkError: string | null;
  sweepError: string | null;
  historyChecked: number;
  rows: DryRunRow[];
}

interface OpenRow {
  awb: string;
  status: string;
  status_raw: string | null;
  last_event_code: string | null;
  cmp_service: string | null;
  cash: string | null;
  collected_cash: string | null;
  delivery_date: Date | string | null;
  under_revision: unknown;
  abs_created_at: Date | string | null;
  first_seen_at: Date | string;
  first_delivered: Date | string | null;
  link_state: string | null;
  link_role: string | null;
  link_method: string | null;
  link_order_id: string | null;
  link_updated_at: Date | string | null;
  link_recompute_requested_at: Date | string | null;
  order_id: string | null;
  order_number: number | null;
  order_status: string | null;
  order_total: string | null;
  payment_method: string | null;
  payment_status: string | null;
  stock_restored: boolean | null;
}

const bump = (m: Record<string, number>, k: string) => {
  m[k] = (m[k] ?? 0) + 1;
};
const underRevisionOf = (v: unknown): boolean | null => (v === true || v === "true" ? true : v === false || v === "false" ? false : null);

export async function runRefreshDryRun(deps: DryRunDeps): Promise<DryRunReport> {
  const now = deps.now ?? new Date();
  const cfg = deps.config;
  const liveCfg = liveConfigOf(cfg);
  const scrub = (v: unknown) => redact(v, [cfg.apiKey], 200);
  const floor = now.getTime() - REFRESH_LOOKBACK_DAYS * DAY_MS;
  const terminal = sql.join(
    REFRESH_TERMINAL_STATUSES.map((s) => sql`${s}`),
    sql`, `,
  );

  const open = await rows<OpenRow>(
    deps.db,
    sql`SELECT s.awb, s.status, s.status_raw, s.last_event_code, s.cmp_service, s.cash, s.collected_cash, s.delivery_date,
               s.raw->'isUnderRevision' AS under_revision, s.abs_created_at, s.first_seen_at,
               (SELECT min(h.observed_at) FROM abs_shipment_status_history h WHERE h.awb = s.awb AND h.status = 'DELIVERED') AS first_delivered,
               l.state AS link_state, l.link_role, l.method AS link_method, l.order_id AS link_order_id,
               l.updated_at AS link_updated_at, l.recompute_requested_at AS link_recompute_requested_at,
               o.id AS order_id, o.order_number, o.status::text AS order_status, o.total AS order_total,
               o.payment_method::text AS payment_method, o.payment_status::text AS payment_status, o.stock_restored
        FROM abs_shipment s
        LEFT JOIN abs_order_link l ON l.awb = s.awb
        LEFT JOIN "order" o ON o.id = l.order_id AND l.state IN ('auto', 'confirmed')
        WHERE s.status NOT IN (${terminal})
        ORDER BY s.awb`,
  );
  const sinceOf = (r: OpenRow) => {
    const created = toDate(r.abs_created_at);
    const first = toDate(r.first_seen_at) as Date;
    return created && created.getTime() < first.getTime() ? created : first;
  };
  const inLookback = open.filter((r) => sinceOf(r).getTime() >= floor);
  const older = open.filter((r) => sinceOf(r).getTime() < floor);

  // Sweep (read-only list calls), exactly the worker's window.
  const fromAbs = new Map<string, { via: "list" | "bulk"; row: NormalizedShipment | null; status: CanonicalStatus; statusRaw: string | null }>();
  const wanted = new Set(inLookback.map((r) => r.awb));
  let sweepPages = 0;
  let sweepRowsRead = 0;
  let sweepComplete = inLookback.length === 0;
  let sweepError: string | null = null;
  if (inLookback.length > 0) {
    const oldest = Math.min(...inLookback.map((r) => sinceOf(r).getTime()));
    const from = new Date(Math.max(oldest, floor) - REFRESH_MARGIN_MS);
    let cursor: string | null = null;
    let page = 1;
    const maxPages = deps.maxPages ?? 50;
    while (sweepPages < maxPages) {
      let res: ParsedListPage;
      try {
        res = await deps.source.listChangedShipments({ from, to: now, cursor, page, limit: 100 });
      } catch (err) {
        sweepError = scrub(err);
        break;
      }
      sweepPages++;
      sweepRowsRead += res.rows.length;
      for (const s of res.rows) {
        if (wanted.delete(s.awb)) fromAbs.set(s.awb, { via: "list", row: s, status: s.status, statusRaw: s.statusRaw });
      }
      if (!res.hasMore || wanted.size === 0) {
        sweepComplete = true;
        break;
      }
      if (res.nextCursor) cursor = res.nextCursor;
      else {
        cursor = null;
        page++;
      }
    }
  }
  const notReturnedBySweep = wanted.size;

  // Bulk fallback (optional): the in-lookback ones the sweep missed + the older ones.
  let bulkAsked = 0;
  let bulkFound = 0;
  let bulkNotFound = 0;
  let bulkError: string | null = null;
  if (deps.useBulk && deps.source.bulkTrack) {
    const ask = [...wanted, ...older.map((r) => r.awb)].slice(0, BULK_REFRESH_MAX_PER_TICK);
    for (let i = 0; i < ask.length; i += 100) {
      const chunk = ask.slice(i, i + 100);
      bulkAsked += chunk.length;
      try {
        const parsed = await deps.source.bulkTrack(chunk);
        for (const f of parsed.found) {
          if (!chunk.includes(f.awb)) continue;
          bulkFound++;
          if (f.status !== "UNKNOWN") fromAbs.set(f.awb, { via: "bulk", row: null, status: f.status, statusRaw: f.statusRaw });
        }
        bulkNotFound += chunk.length - parsed.found.filter((f) => chunk.includes(f.awb)).length;
      } catch (err) {
        bulkError = scrub(err);
        break;
      }
    }
  }

  const transitions: Record<string, number> = {};
  const decisions: Record<string, number> = {};
  const blockedByReason: Record<string, number> = {};
  const out: DryRunRow[] = [];
  const wouldAutoDeliverOrders: number[] = [];
  const alreadyDeliveredOrders: number[] = [];
  let unchanged = 0;
  let changed = 0;
  let historyChecked = 0;

  for (const r of [...inLookback, ...older]) {
    const seen = fromAbs.get(r.awb);
    const base: DryRunRow = {
      orderNumber: r.order_number ?? null,
      awbLast4: r.awb.slice(-4),
      storedStatus: r.status,
      absStatus: seen?.status ?? null,
      via: seen?.via ?? null,
      changed: false,
      websiteStatus: r.order_status ?? null,
      decision: null,
      reason: null,
      live: null,
      liveReason: null,
    };
    if (!seen) {
      out.push(base);
      continue;
    }
    // The values the worker would store: the full list row, or (bulk) the stored row with the new status.
    const row = seen.row;
    const ship = {
      status: seen.status,
      statusRaw: seen.statusRaw,
      lastEventCode: row ? row.lastEventCode : r.last_event_code,
      cmpService: row ? row.cmpService : r.cmp_service,
      cash: row ? row.cash : parseMoney(r.cash),
      collectedCash: row ? row.collectedCash : parseMoney(r.collected_cash),
      deliveryDate: row ? row.deliveryDate : toDate(r.delivery_date),
      isUnderRevision: row ? underRevisionOf(row.raw?.isUnderRevision) : underRevisionOf(r.under_revision),
    };
    // Same change test as the worker: list rows by fingerprint, bulk by status.
    const storedFp = shipmentFingerprint({
      status: r.status,
      statusRaw: r.status_raw,
      lastEventCode: r.last_event_code,
      cash: parseMoney(r.cash),
      collectedCash: parseMoney(r.collected_cash),
      deliveryDate: toDate(r.delivery_date),
      underRevision: r.under_revision,
    });
    const isChanged = row ? storedFp !== shipmentFingerprint({ ...row, underRevision: row.raw?.isUnderRevision }) : seen.status !== r.status;
    if (!isChanged) {
      unchanged++;
      out.push(base);
      continue;
    }
    changed++;
    if (seen.status !== r.status) bump(transitions, `${r.status} → ${seen.status}`);

    const usable = (r.link_state === "auto" || r.link_state === "confirmed") && r.order_id;
    const orderStatus = usable ? (r.order_status as WebsiteOrderStatus) : null;
    const order = usable
      ? { total: parseMoney(r.order_total) ?? 0, expectedCod: expectedCodFor({ total: r.order_total ?? "0", paymentMethod: r.payment_method ?? "", paymentStatus: r.payment_status ?? "" }) }
      : null;
    const verdict = decide({
      orderStatus,
      shipment: { status: ship.status, cash: ship.cash, collectedCash: ship.collectedCash },
      link: r.link_state ? { state: r.link_state as never, role: (r.link_role ?? "primary") as never, reasonCode: null } : null,
      orderTotal: order?.total ?? null,
      expectedCod: order?.expectedCod ?? null,
      codToleranceEgp: cfg.codToleranceEgp,
    });
    bump(decisions, `${verdict.decision} / ${verdict.reasonCode}`);
    const rowOut: DryRunRow = { ...base, changed: true, decision: verdict.decision, reason: verdict.reasonCode };
    if (ship.status === "DELIVERED" && orderStatus === "delivered") {
      alreadyDeliveredOrders.push(Number(r.order_number));
    }

    if (verdict.decision === "would_mark_delivered" && usable && r.order_id) {
      // The decision row the worker would upsert (same dedupe key → the existing row, if any).
      const key = decisionDedupeKey(r.awb, ship.status, orderStatus, verdict.decision);
      const [existing] = await rows<{ id: string; created_at: Date | string; acknowledged_at: Date | string | null; applied: boolean }>(
        deps.db,
        sql`SELECT id, created_at, acknowledged_at, applied FROM abs_tracking_decision WHERE dedupe_key = ${key}`,
      );
      const [fp] = await rows<{ at: Date | string | null }>(
        deps.db,
        sql`SELECT min(created_at) AS at FROM abs_tracking_decision WHERE awb = ${r.awb} AND decision = 'would_mark_delivered' AND order_id = ${r.order_id}::uuid`,
      );
      const firstProposedAt = toDate(fp?.at) ?? now;
      const side = await loadOrderSideFacts(deps.db, { awb: r.awb, orderId: r.order_id, decisionId: existing?.id ?? null, firstProposedAt });
      const facts: LiveFacts = {
        now,
        decision: {
          id: existing?.id ?? "dry-run",
          awb: r.awb,
          orderId: r.order_id,
          decision: verdict.decision,
          createdAt: toDate(existing?.created_at) ?? now,
          lastSeenAt: now,
          acknowledgedAt: toDate(existing?.acknowledged_at),
          applied: existing?.applied === true,
          orderStatusAtDecision: orderStatus,
          orderTotalAtDecision: order?.total ?? null,
          isLatest: true,
        },
        link: {
          state: String(r.link_state),
          role: String(r.link_role),
          method: r.link_method,
          orderId: r.link_order_id,
          updatedAt: toDate(r.link_updated_at) as Date,
          recomputeRequestedAt: toDate(r.link_recompute_requested_at),
        },
        shipment: {
          status: ship.status,
          lastEventCode: ship.lastEventCode,
          cmpService: ship.cmpService,
          collectedCash: ship.collectedCash,
          deliveryDate: ship.deliveryDate,
          isUnderRevision: ship.isUnderRevision,
          firstSeenDeliveredAt: toDate(r.first_delivered) ?? now,
        },
        order: {
          id: r.order_id,
          status: String(r.order_status),
          total: order?.total ?? 0,
          paymentMethod: String(r.payment_method),
          paymentStatus: String(r.payment_status),
          stockRestored: r.stock_restored === true,
        },
        ...side,
        humanUnlinked: await loadHumanUnlinked(deps.db, r.awb),
      };
      let live: LiveVerdict = preCheck(facts, liveCfg);
      // History as of the first tick after the settle window (the earliest it could apply).
      if (live.ok && deps.checkHistory && deps.source.getHistory && historyChecked < DRY_RUN_HISTORY_CALLS) {
        historyChecked++;
        let h: { ok: true; events: HistoryEvent[] } | { ok: false; error: string };
        try {
          h = { ok: true, events: await deps.source.getHistory(r.awb) };
        } catch (err) {
          h = { ok: false, error: scrub(err) };
        }
        live = historyCheck(h, { now: new Date(now.getTime() + liveCfg.settleMinutes * MIN_MS), shipment: facts.shipment }, liveCfg);
      }
      if (live.ok) {
        rowOut.live = liveCfg.requireApproval ? "would_be_ready_for_approval" : "would_auto_deliver";
        wouldAutoDeliverOrders.push(Number(r.order_number));
      } else {
        rowOut.live = "blocked";
        rowOut.liveReason = live.reason;
        bump(blockedByReason, live.reason);
      }
    } else {
      rowOut.live = "not_proposed";
    }
    out.push(rowOut);
  }

  const appliedToday = await liveAppliedToday(deps.db, now);
  const eligible = wouldAutoDeliverOrders.length;
  const leftUnderTodaysCap = Math.max(0, liveCfg.dailyCap - appliedToday);
  const auto = !liveCfg.requireApproval;
  return {
    generatedAt: now.toISOString(),
    lookbackDays: REFRESH_LOOKBACK_DAYS,
    live: { requireApproval: liveCfg.requireApproval, settleMinutes: liveCfg.settleMinutes, maxPerTick: liveCfg.maxPerTick, dailyCap: liveCfg.dailyCap, appliedToday },
    counts: {
      openTotal: open.length,
      openInLookback: inLookback.length,
      openOlderThanLookback: older.length,
      sweepPages,
      sweepRowsRead,
      sweepComplete,
      returnedBySweep: inLookback.length - notReturnedBySweep,
      notReturnedBySweep,
      bulkAsked,
      bulkFound,
      bulkNotFound,
      unchanged,
      changed,
      transitions,
      decisions,
      alreadyDeliveredOnWebsite: alreadyDeliveredOrders.length,
      wouldAutoDeliver: auto ? eligible : 0,
      wouldBeReadyForApproval: auto ? 0 : eligible,
      blockedByReason,
      ticksToApply: auto && eligible > 0 ? Math.ceil(Math.min(eligible, leftUnderTodaysCap) / Math.max(1, liveCfg.maxPerTick)) : 0,
      leftUnderTodaysCap,
    },
    wouldAutoDeliverOrders: wouldAutoDeliverOrders.sort((a, b) => a - b),
    alreadyDeliveredOrders: alreadyDeliveredOrders.sort((a, b) => a - b),
    bulkError,
    sweepError,
    historyChecked,
    rows: out,
  };
}

export function formatDryRunSummary(r: DryRunReport): string {
  const c = r.counts;
  const kv = (m: Record<string, number>) =>
    Object.entries(m)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `    ${String(n).padStart(4)}  ${k}`)
      .join("\n") || "    (none)";
  const mode = r.live.requireApproval ? "approval (nothing applies until the button)" : "automatic";
  return [
    `ABS refresh dry run — ${r.generatedAt} (read-only; nothing was written)`,
    "",
    `Open shipments: ${c.openTotal} (${c.openInLookback} created in the last ${r.lookbackDays} days, ${c.openOlderThanLookback} older)`,
    `Sweep: ${c.sweepPages} page(s), ${c.sweepRowsRead} row(s) read, ${c.sweepComplete ? "complete" : "INCOMPLETE"}${r.sweepError ? ` — error: ${r.sweepError}` : ""}`,
    `  returned ${c.returnedBySweep}, not returned ${c.notReturnedBySweep}`,
    c.bulkAsked || r.bulkError ? `Bulk: asked ${c.bulkAsked}, found ${c.bulkFound}, not found ${c.bulkNotFound}${r.bulkError ? ` — error: ${r.bulkError}` : ""}` : "Bulk: not asked (pass --bulk)",
    "",
    `Unchanged: ${c.unchanged}   Changed: ${c.changed}`,
    "Status changes (stored → ABS):",
    kv(c.transitions),
    "Decisions for the changed shipments:",
    kv(c.decisions),
    "",
    `Already Delivered on the website (no change, never re-marked): ${c.alreadyDeliveredOnWebsite}${r.alreadyDeliveredOrders.length ? ` — ${r.alreadyDeliveredOrders.map((n) => `#${n}`).join(", ")}` : ""}`,
    `Live mode: ${mode}; settle ${r.live.settleMinutes} min; ${r.live.maxPerTick}/tick; cap ${r.live.dailyCap}/day (${r.live.appliedToday} applied today)`,
    `${r.live.requireApproval ? "Would be Ready for approval" : "Would be marked Delivered automatically"}: ${r.wouldAutoDeliverOrders.length}${r.wouldAutoDeliverOrders.length ? ` — ${r.wouldAutoDeliverOrders.map((n) => `#${n}`).join(", ")}` : ""}`,
    r.historyChecked ? `  (fresh ABS history checked for ${r.historyChecked} of them)` : "  (history not checked: pass --history)",
    r.live.requireApproval ? "" : `  first tick ≥ ${r.live.settleMinutes} min after the first sweep; ${c.ticksToApply} tick(s) at ${r.live.maxPerTick}/tick; ${c.leftUnderTodaysCap} left under today's cap`,
    "Proposed Delivered but blocked by a live rule:",
    kv(c.blockedByReason),
  ].join("\n");
}
