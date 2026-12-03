import { sql } from "drizzle-orm";
import type { DatabaseClient } from "#root/shared/database/drizzle/db";
import type { PurchaseOwner } from "./ownership";

/**
 * The ONLY way a decided purchase owner changes: an explicit admin action,
 * recorded on the row itself (owner_previous, owner_override_at / _by /
 * _note, owner_reason = 'owner_override') and in the server log.
 *
 * The DB trigger ga4_purchase_outbox_owner_guard (migration 0075) rejects
 * every other change of purchase_owner / owner_reason / owner_decided_at;
 * this function lifts it for its own transaction only (set_config(…, true)).
 *
 * Allowed only while nothing has been, or may have been, delivered:
 *   server → browser_fallback: status pending / held / failed, no attempt
 *     with an unknown outcome, never consent-held (an override never
 *     bypasses consent), no browser claim. The worker stops; the
 *     confirmation page may then claim it.
 *   browser_fallback → server: status browser_fallback (unclaimed). The
 *     worker picks it up (and holds it if there is no client id).
 * Never on shadow rows (prospective only) or historical rows (no owner).
 */
export type OverrideResult =
  | { ok: true; from: PurchaseOwner; to: PurchaseOwner }
  | { ok: false; reason: "not_found_or_not_eligible" };

export async function overrideGa4PurchaseOwner(
  db: Pick<DatabaseClient, "transaction">,
  input: { orderId: string; to: PurchaseOwner; actor: string; note: string },
  now: Date = new Date(),
): Promise<OverrideResult> {
  const note = input.note.trim().slice(0, 500);
  const actor = input.actor.trim().slice(0, 200);
  if (!note || !actor) return { ok: false, reason: "not_found_or_not_eligible" };
  const iso = now.toISOString();
  const from: PurchaseOwner = input.to === "server" ? "browser_fallback" : "server";
  const eligible =
    input.to === "browser_fallback"
      ? sql`purchase_owner = 'server' AND status IN ('pending', 'held', 'failed') AND ambiguous_attempts = 0
            AND owner_reason IS DISTINCT FROM 'consent_held'`
      : sql`purchase_owner = 'browser_fallback' AND status = 'browser_fallback'`;
  const nextStatus = input.to === "browser_fallback" ? "browser_fallback" : "pending";

  const rows = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('perce.ga4_owner_override', 'on', true)`);
    const result = await tx.execute(sql`
      UPDATE ga4_purchase_outbox
      SET owner_previous = purchase_owner,
          purchase_owner = ${input.to},
          owner_reason = 'owner_override',
          owner_decided_at = ${iso}::timestamptz,
          owner_override_at = ${iso}::timestamptz,
          owner_override_by = ${actor},
          owner_override_note = ${note},
          status = ${nextStatus},
          held_reason = NULL,
          next_attempt_at = ${iso}::timestamptz,
          locked_until = NULL,
          updated_at = ${iso}::timestamptz
      WHERE order_id = ${input.orderId}::uuid
        AND mode = 'server'
        AND browser_claim_id IS NULL
        AND ${eligible}
      RETURNING id
    `);
    return (result as unknown as { rows: unknown[] }).rows;
  });
  if (rows.length !== 1) return { ok: false, reason: "not_found_or_not_eligible" };
  console.info(`[GA4 Purchase] owner override: order ${input.orderId} ${from} → ${input.to}`);
  return { ok: true, from, to: input.to };
}
