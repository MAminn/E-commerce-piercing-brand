# WhatsApp order confirmation

Automatic confirmation of new COD orders over the WhatsApp Cloud API, sent from the
dedicated confirmation number (+20 150 311 3922). The customer-support number
(+20 10 35790911, WABA `1576999750297285`, phone id `1287052047834595`) is never
used: boot refuses pilot/live if it is configured as the sender, and webhook events
for any other phone number id are ignored.

## Flow

0. Checkout (COD, live — or pilot for an allow-listed number):
   - default (switch off): an optional opt-in checkbox (checkout-v2), never pre-ticked;
   - `WHATSAPP_CHECKOUT_CONSENT_REQUIRED=true` (checkout-v3, PROPOSED, pending legal
     review): a **required choice of how the order is confirmed** — "On WhatsApp" (the
     explicit WhatsApp opt-in) or "By phone call" (no WhatsApp at all) — nothing
     preselected. Checkout will not submit without a choice and `order.create` refuses an
     order without one (nothing written).
   A ticked box / WhatsApp choice is stored as consent evidence in `wa_checkout_consent`, in
   the order's own transaction (`consent.ts`). A phone choice is never consent: the order
   is listed `ineligible: phone_requested` with a **Call to confirm** task (`call_to_confirm`).
   An explicit phone choice always wins over a tick, whatever the switch (T3).
1. Order committed (COD) → `queueWhatsAppConfirmation` (create-order service, after the
   order-email queue). Writes `wa_order_confirmation` + `wa_outbox` once
   (unique `order_id` / `dedupe_key`). Never throws, never calls Meta. If this step is
   lost (restart, database error), the scheduler enqueues the order from its consent
   evidence (step 0 of `runScheduler`: evidence 2 min – 24 h old with no confirmation row).
2. Worker (`worker.ts`, every 15 s) claims due outbox rows with `FOR UPDATE SKIP LOCKED`,
   re-checks the order is still `pending`, the row's checkout consent and that the
   current mode may message the number, respects pause + daily cap, sends the
   `order_confirmation_ar` template with three quick replies whose payloads are
   `wa1:<c|m|x>:<token>`.
3. Webhook `POST /api/webhooks/whatsapp` (HMAC `X-Hub-Signature-256`) stores every event
   once in `wa_inbound_event`, answers 200, then processes it:
   - **confirm** → `pending → processing` through `applyOrderStatusChange` (system actor,
     note `[WA auto] …`) — only if still pending, not archived, no ABS link/decision,
     the mode may act on that number, and the row carries checkout consent;
   - **modify / cancel** → staff review item only (no order or stock change);
   - free text / unmatched / failed delivery → staff review item.
4. Scheduler (every 10 min): one reminder after 24 h, follow-up item after 48 h,
   `superseded` once staff moved the order themselves.

## Modes (`WHATSAPP_CONFIRM_MODE`)

| Mode | Checkout opt-in box | Recorded | Sends | Changes orders |
|---|---|---|---|---|
| `off` (default) | hidden | nothing (no query at all) | no | no |
| `shadow` | hidden | every eligible COD order, without asking (`consent_source = 'shadow_not_asked'`), payload stored as `shadow_skipped` | no | no (records `would_apply`) |
| `pilot` | shown (COD only) once the shopper types an allow-listed mobile number: optional box (switch off) or required WhatsApp/phone choice (switch on) | allow-listed + WhatsApp → queued; phone → `ineligible: phone_requested` + staff call item; no choice → refused (switch on) / `ineligible: no_consent` (switch off); any other number → shadow record | only to allow-listed numbers that **opted in** | only for those |
| `live` | shown to everyone paying COD: optional box (switch off) or required WhatsApp/phone choice (switch on) | WhatsApp → queued; phone → `ineligible: phone_requested` + staff call item; no choice → refused (switch on) / `ineligible: no_consent` (switch off) | only to orders that **opted in** | yes (confirm only) |

**Rollout switch `WHATSAPP_CHECKOUT_CONSENT_REQUIRED` — checkout-v3 (PROPOSED)** (default
off; only the exact value `true` turns it on). On, for a cash-on-delivery order that would be
messaged, checkout shows a required block (`shared/whatsapp/consent-text.ts`,
`CONFIRMATION_CHOICE_TEXT`) that keeps two things apart:
- a **contractual order-processing notice** ("Percé confirms every cash-on-delivery order
  with you before it ships") — information, not consent;
- the **recipient opt-in Meta requires**, only in the "On WhatsApp" option (names Percé,
  WhatsApp, the number, the messages, how to STOP). Choosing it is the opt-in; "By phone
  call" is always offered, so the WhatsApp opt-in is never a condition of buying (evidence
  column `required` = false for v3).

Off: the optional box exactly as before. The switch never turns the confirmation system off
(that is `WHATSAPP_CONFIRM_MODE`). Never required, and not shown, for card payments or in
off / shadow; a landline is never refused. The server's refusal text is bilingual; current
checkout replaces it with its own message (EN/AR) and shows the choice; an older cached page
shows the text next to its own box (a tick there is accepted and recorded as `checkout-v2`,
`required` = true). **Turning the switch on needs owner approval** of the wording and the
legal basis.

**Consent wording is Arabic-primary** (T4; versions `optin-ar1` for the optional box,
`choice-ar1` for the WhatsApp option; `shared/whatsapp/consent-text.ts`): Arabic checkout
shows the Arabic text; English checkout shows the Arabic text (lang="ar", dir="rtl") and,
labelled, its English translation — and records exactly that. Older versions (`checkout-v1..v3`)
stay as recorded. All wording is PROPOSED pending legal approval.

**Call to confirm queue** (T2): dashboard card at the top of WhatsApp Confirmations, oldest
first — order number, customer, phone (tel: link), current order status, who took it.
Outcome buttons (Confirmed by phone / No answer / Customer cancels) only close or annotate
the task; staff change the order in Orders. One open task per order.

**Message-log retention** (T1, `WHATSAPP_MESSAGE_RETENTION_DAYS`, unset by default = keep;
≥ 30): the scheduler deletes old `wa_order_confirmation`, `wa_outbox` and `wa_inbound_event`
rows (`retention.ts`, with a dry-run mode) but never anything still needed — awaiting
confirmations, pending/in-flight outbox rows, unprocessed events, orders still pending,
orders with an open staff case. `wa_opt_out` (STOP) and `wa_review_item` are never deleted.

**Phone-confirmation fallback** — staff call to confirm (review queue / "Not sent") when:
the shopper chose a phone call (`phone_requested`), did not opt in (`no_consent`, switch
off), has a landline (`invalid_phone`), opted out (`opted_out`, or STOP later), the message
failed (`failed_send`), or there is no reply after 48 h (`no_reply_48h`). See the runbook.

There is no marketing opt-in at checkout (the mailing list is separate). WhatsApp consent
here covers order messages only and is never used for marketing templates.

**Consent evidence (`wa_checkout_consent`, migration 0074):** one row per ticked order,
written in the order's transaction and never updated. It holds the phone number as typed,
the normalised recipient, the text version, the language, **the exact sentence shown**
(the server's own copy from `shared/whatsapp/consent-text.ts`, never text from the
client), whether it was required, the mode, the time and, per
`WHATSAPP_CONSENT_REQUEST_DETAILS`, request details: `anonymized` (default: IP with the
host part zeroed, no user agent), `none`, or `full` (IP + user agent). A wording change is
a new version in that file. Orders placed before 0074, or without the tick, have no
evidence row and are never messaged or backfilled.

**Retention (`WHATSAPP_CONSENT_RETENTION_DAYS`):** unset by default, and then nothing is
ever deleted. Set to a whole number of days ≥ 30 (smaller or malformed values are ignored
with a boot warning), the scheduler deletes evidence rows older than that, in batches
(`purgeExpiredConsentEvidence`, which also has a dry-run mode). Orders are never touched.
Set it only once the owner has approved a retention period.

**Consent:** only the shopper's own tick at checkout (`consent_source = 'checkout'`,
`consent_at` set) allows a real send. The pilot allow-list decides who *may* be
messaged; it is never consent. The rule is enforced three times: at enqueue, by the
worker right before sending, and when a reply arrives (a confirm on a row without
consent is recorded with `status_skip_reason = 'no_consent'` and never changes the
order). In pilot the worker also re-checks the allow-list, so a row queued under live
is deferred, not sent, while the app runs pilot. Rules: `eligibility.ts`.

Shadow records made without asking open no staff item (an invalid or opted-out number
is just listed); those items are opened only when the shopper ticked the box.

Effective mode is `off` without migrations 0073 and 0074; pilot/live fall back to `shadow` when
any credential is missing. `wa_settings.paused` turns pilot/live into shadow at runtime
(the checkout box follows the effective mode, not the pause).

## Opt-out (STOP)

A customer who replies **STOP** / **unsubscribe** / **إيقاف** / **توقف** / **إلغاء الاشتراك**
(any case; surrounding spaces, punctuation, quotation marks, emoji, tatweel and alef-hamza
variants ignored; the WHOLE message must be the word, so "stop sending the wrong size"
is not an opt-out) is never sent another automatic message (`opt-out.ts`):

- STOP records `wa_opt_out`, cancels every unsent outbox row addressed to the number
  (confirmations and reminders), closes unsent confirmations as `ineligible: opted_out`
  and opens a staff item for each affected order (confirm by hand).
- The scheduler never queues a reminder for an opted-out number; enqueue never queues a
  later order from it.
- The worker checks opt-out before **every** send, under a per-recipient transaction
  lock (`pg_advisory_xact_lock`) held until Meta answers; STOP takes the same lock. A
  send either started before the STOP was recorded, or it is never made.
- A button press after STOP is still honoured (it is the customer's own answer).

## Isolation guarantees

- No foreign keys from `wa_*` to `order` (no locks on website tables).
- No new `order_log` actions — the ERP export ships `order_log` events, so the only
  thing the ERP ever sees from this feature is the normal `status_changed` row of a
  confirmation.
- ABS live counts non-`[ABS auto]` status changes as human changes; confirmation never
  touches an order that has an ABS link or decision.
- Order emails are untouched (separate queue, separate code path).

## Failure handling

| Outcome | Action |
|---|---|
| 2xx + message id | `sent` |
| HTTP 429, throttling codes (4, 80007, 130429, 131056), DNS / connection refused before send | retry with backoff (1 m, 5 m, 30 m, 2 h), max 5 |
| permanent (e.g. 131026, template/auth errors) | `failed` + staff item |
| timeout / no response, any other 5xx, 2xx without a message id | `failed:ambiguous` + staff item; **never re-sent** (could duplicate). `biz_opaque_callback_data` lets a later status webhook recover the wamid |

## Tests

- `__tests__/unit.test.ts` — config, phone, payload, signature, webhook parsing, Graph client, decision matrix.
- `__tests__/consent.test.ts` — the required-acknowledgment rule, evidence plan, consent texts.
- `__tests__/whatsapp-confirmation.integration.test.ts` — real Postgres (`TEST_DATABASE_URL`).
- `pages/checkout/__tests__/checkout-whatsapp-opt-in.test.tsx` — the checkout box on both templates.

## Admin

`/dashboard/whatsapp-confirmations`: KPIs, staff queue (take / done / dismiss with note),
confirmation list by state, pause/resume, and (shadow only, superadmin) simulated replies.
