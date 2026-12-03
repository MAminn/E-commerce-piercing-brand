-- GA4 purchase ownership, browser claims and shadow observations
-- (backend/pixel-tracking/ga4-purchase/README.md, "Ownership").
--
-- Additive only: NULLable columns on the two GA4 purchase tables from 0069,
-- plus one trigger that makes a decided owner and a taken browser claim
-- immutable. No existing row is rewritten: every column is NULL on rows
-- written before this migration ("historical" rows), and the code never
-- claims, sends or rewrites a row whose purchase_owner is NULL.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE FUNCTION and
-- DROP TRIGGER IF EXISTS. Re-running the file is a no-op.
--
-- Effective mode: shadow / server need these columns and the trigger as well
-- as 0069's tables (readiness.ts); without them the app runs in browser mode.
--
-- Rollback (documentation only, never run automatically):
--   DROP TRIGGER IF EXISTS ga4_purchase_outbox_owner_guard ON ga4_purchase_outbox;
--   DROP FUNCTION IF EXISTS ga4_purchase_outbox_owner_guard();
--   ALTER TABLE ... DROP COLUMN ...;  (each column below)
SET lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "ga4_purchase_context" ADD COLUMN IF NOT EXISTS "client_id_source" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_context" ADD COLUMN IF NOT EXISTS "session_id_source" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_context" ADD COLUMN IF NOT EXISTS "browser_token_hash" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_context" ADD COLUMN IF NOT EXISTS "captured_mode" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "purchase_owner" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "owner_reason" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "owner_decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "owner_previous" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "owner_override_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "owner_override_by" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "owner_override_note" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "confirmation_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "browser_claim_id" uuid;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "browser_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "browser_claim_kind" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "browser_dispatched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "browser_dispatch_ms" integer;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "observed_claim_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "observed_dispatched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "observed_dispatch_ms" integer;--> statement-breakpoint
ALTER TABLE "ga4_purchase_outbox" ADD COLUMN IF NOT EXISTS "browser_claim_mode" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_context" ADD COLUMN IF NOT EXISTS "decision_requests" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ga4_purchase_context" ADD COLUMN IF NOT EXISTS "decision_first_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ga4_purchase_context" ADD COLUMN IF NOT EXISTS "decision_last_reason" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_context" ADD COLUMN IF NOT EXISTS "decision_client_outcome" text;--> statement-breakpoint
ALTER TABLE "ga4_purchase_context" ADD COLUMN IF NOT EXISTS "decision_client_ms" integer;--> statement-breakpoint
ALTER TABLE "ga4_purchase_context" ADD COLUMN IF NOT EXISTS "decision_client_action" text;--> statement-breakpoint
-- A decided owner never changes, and a historical row never gains one, except
-- inside overrideGa4PurchaseOwner (it sets perce.ga4_owner_override for its
-- own transaction only and logs the change). A browser claim, once taken, is
-- never released or replaced.
CREATE OR REPLACE FUNCTION ga4_purchase_outbox_owner_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.purchase_owner IS DISTINCT FROM OLD.purchase_owner
      OR NEW.owner_reason IS DISTINCT FROM OLD.owner_reason
      OR NEW.owner_decided_at IS DISTINCT FROM OLD.owner_decided_at)
     AND coalesce(current_setting('perce.ga4_owner_override', true), '') <> 'on' THEN
    RAISE EXCEPTION 'ga4_purchase_outbox: purchase owner is immutable (order %)', OLD.order_id
      USING ERRCODE = 'P0001';
  END IF;
  IF OLD.browser_claim_id IS NOT NULL
     AND NEW.browser_claim_id IS DISTINCT FROM OLD.browser_claim_id THEN
    RAISE EXCEPTION 'ga4_purchase_outbox: a browser claim is never released or replaced (order %)', OLD.order_id
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS ga4_purchase_outbox_owner_guard ON "ga4_purchase_outbox";
--> statement-breakpoint
CREATE TRIGGER ga4_purchase_outbox_owner_guard
  BEFORE UPDATE ON "ga4_purchase_outbox"
  FOR EACH ROW EXECUTE FUNCTION ga4_purchase_outbox_owner_guard();
