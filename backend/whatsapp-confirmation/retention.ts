import { sql } from "drizzle-orm";
import type { DatabaseClient } from "#root/shared/database/drizzle/db";

/**
 * Retention for WhatsApp message logs (T1): wa_order_confirmation, wa_outbox
 * and wa_inbound_event rows older than WHATSAPP_MESSAGE_RETENTION_DAYS.
 *
 * Disabled unless a period is configured (unset by default). Never deleted,
 * whatever their age:
 *   - wa_opt_out (STOP enforcement) and wa_review_item (staff cases) — not
 *     touched at all; wa_checkout_consent has its own retention.
 *   - a confirmation still awaiting the customer (queued / sent / delivered /
 *     read / reminder_sent), or whose order is still pending (not archived),
 *     or with an open / in-progress staff case, or with an outbox row still
 *     pending / sending. Its outbox rows and its inbound events stay too.
 *   - outbox rows that are pending or sending (not yet sent / in flight).
 *   - inbound events not yet processed (the scheduler may still replay them).
 * Deduplication keeps working: a confirmation exists once per order and is
 * created only at checkout (or by the 24 h backfill), and Meta's webhook
 * retries end within days, far inside the 30-day minimum.
 */

export interface MessageLogPurgeResult {
  confirmations: number;
  outbox: number;
  inboundEvents: number;
}

const AWAITING = sql.raw(`('queued','sent','delivered','read','reminder_sent')`);

/**
 * Orders whose WhatsApp records must be kept: awaiting confirmation, order
 * still pending, open staff case, or an unsent outbox row.
 */
const PROTECTED_ORDERS = sql`(
  SELECT c.order_id FROM wa_order_confirmation c WHERE c.state IN ${AWAITING}
  UNION SELECT o.id FROM "order" o WHERE o.status = 'pending' AND o.archived_at IS NULL
  UNION SELECT r.order_id FROM wa_review_item r WHERE r.order_id IS NOT NULL AND r.status IN ('open','in_progress')
  UNION SELECT b.order_id FROM wa_outbox b WHERE b.status IN ('pending','sending')
)`;

export async function purgeExpiredMessageLogs(
  db: DatabaseClient,
  opts: { retentionDays: number | null; now?: Date; limit?: number; dryRun?: boolean },
): Promise<MessageLogPurgeResult> {
  const none = { confirmations: 0, outbox: 0, inboundEvents: 0 };
  if (opts.retentionDays === null || !Number.isSafeInteger(opts.retentionDays) || opts.retentionDays <= 0) return none;
  const cutoff = new Date((opts.now ?? new Date()).getTime() - opts.retentionDays * 86_400_000).toISOString();
  const limit = Math.max(1, Math.min(opts.limit ?? 500, 5000));

  const eligibleConfirmations = sql`
    SELECT c.id, c.order_id FROM wa_order_confirmation c
    WHERE c.state NOT IN ${AWAITING}
      AND c.created_at < ${cutoff}::timestamptz
      AND c.updated_at < ${cutoff}::timestamptz
      AND c.order_id NOT IN ${PROTECTED_ORDERS}
    ORDER BY c.updated_at
    LIMIT ${limit}`;
  // Outbox rows already finished (sent / failed / cancelled / shadow_skipped)
  // whose order is not protected.
  const eligibleOutbox = sql`
    SELECT b.id FROM wa_outbox b
    WHERE b.status IN ('sent','failed','cancelled','shadow_skipped')
      AND b.updated_at < ${cutoff}::timestamptz
      AND b.order_id NOT IN ${PROTECTED_ORDERS}
    ORDER BY b.updated_at
    LIMIT ${limit}`;
  // Processed events only; an event tied to a protected order stays.
  const eligibleInbound = sql`
    SELECT e.id FROM wa_inbound_event e
    WHERE e.processed_at IS NOT NULL
      AND e.received_at < ${cutoff}::timestamptz
      AND (e.order_id IS NULL OR e.order_id NOT IN ${PROTECTED_ORDERS})
    ORDER BY e.received_at
    LIMIT ${limit}`;

  const count = async (q: ReturnType<typeof sql>) =>
    ((await db.execute(sql`SELECT count(*)::int AS n FROM (${q}) x`)) as unknown as { rows: Array<{ n: number }> }).rows[0]?.n ?? 0;

  if (opts.dryRun) {
    return { confirmations: await count(eligibleConfirmations), outbox: await count(eligibleOutbox), inboundEvents: await count(eligibleInbound) };
  }

  return await db.transaction(async (tx) => {
    const del = async (table: string, q: ReturnType<typeof sql>) =>
      ((await tx.execute(sql`DELETE FROM ${sql.raw(table)} WHERE id IN (SELECT id FROM (${q}) x) RETURNING id`)) as unknown as { rows: unknown[] }).rows
        .length;
    // Outbox first (finished rows of unprotected orders), then confirmations,
    // then processed events. Each step re-evaluates the protection rules.
    const outbox = await del("wa_outbox", eligibleOutbox);
    const confirmations = await del("wa_order_confirmation", eligibleConfirmations);
    const inboundEvents = await del("wa_inbound_event", eligibleInbound);
    return { confirmations, outbox, inboundEvents };
  });
}
