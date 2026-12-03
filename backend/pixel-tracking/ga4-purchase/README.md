# GA4 server-owned purchase (`GA4_PURCHASE_OWNER`)

GA4's `purchase` event is sent from the **verified backend order** through a
durable outbox, instead of depending on the shopper's browser reaching
`/order-confirmation`.

Every other GA4 event, the Meta pixel, the `/api/track` beacon and Meta CAPI
work exactly as before in every mode. The legacy every-event mirror
(`GA4_MP_MODE=legacy_all`) is a separate switch. It stays off and is not
used here.

## Modes

| `GA4_PURCHASE_OWNER` | Browser GA4 `purchase` | Server rows written | Requests to GA4 |
|---|---|---|---|
| `browser` (default, also unset or unknown) | sent, as before, after a per-order backend decision | context only (once 0075 is applied) | none |
| `shadow` | sent, as before, after a per-order backend decision | context + outbox (`status=shadow`, prospective owner), payload prepared | **none** |
| `server` | only for `browser_fallback` orders, after an atomic claim | context + outbox (`pending` / `browser_fallback` / `held`) | worker sends `server`-owned rows |

**Requested vs effective mode.** The env value is the *requested* mode. The
*effective* mode stays `browser` until the boot check
(`readiness.ts`) finds three things from migration 0069: both tables, and the
unique index on `order_id`.

The SSR flag the page receives (`trackingFlags.ga4BrowserPurchase`) and every
server path read the effective mode. A missing migration therefore can never
leave a purchase that nobody sends.

**Rollback:** set `GA4_PURCHASE_OWNER=browser` (or remove it) and restart.
See "Mode transitions" below for exactly what happens to each order.

**Migration 0075** (ownership, claims, observations, owner trigger) is
required for `shadow` / `server` too: readiness also checks its columns and
the `ga4_purchase_outbox_owner_guard` trigger. The check now runs at boot in
every mode; in `browser` mode it only enables the context capture.

## Ownership (`ownership.ts`, migration 0075)

Decided ONCE per order, inside the milestone's own transaction (COD: order
creation; online: the transition to `paid`), from the context captured at
order.create and the GA4 row's consent policy, and stored on the outbox row:

| Context at the milestone | `purchase_owner` | `owner_reason` | status (server mode) |
|---|---|---|---|
| consent required and not granted (denied **or unknown**) | `server` | `consent_held` | `held`: nobody sends it |
| valid client id (`_ga`, else gtag, else `perce_ga_cid`) | `server` | `valid_client_id` | `pending` → worker |
| context row, no valid client id | `browser_fallback` | `missing_client_id` | `browser_fallback` → page claim |
| no context row (placed before 0075 / storage not ready) | `browser_fallback` | `missing_context` | `browser_fallback` → page claim |

In `shadow` mode the same decision is recorded with `status = shadow`: it is
PROSPECTIVE ownership, i.e. what server mode would have done. Nothing acts
on it.

**Immutable.** The trigger rejects any change of `purchase_owner`,
`owner_reason` or `owner_decided_at`, an owner appearing on a historical
row, and releasing or replacing a taken browser claim. The only exception is
`overrideGa4PurchaseOwner` (admin `pixelTracking.ga4Purchase.overrideOwner`):
logged on the row (`owner_previous`, `owner_override_at/_by/_note`,
`owner_reason = owner_override`) and in the server log, and allowed only
before anything can have been delivered (no claim, no attempt with an
unknown outcome; never for consent-held, shadow or historical rows).

**Historical rows** (written before 0075, `purchase_owner IS NULL`) are never
claimed by the worker, never claimed by a browser and never rewritten.

## Identifiers (`identifiers.ts` `resolveGa4Identity`)

Client id priority: 1. the `_ga` cookie on the order request, 2. gtag's
`client_id` read by checkout, 3. the `perce_ga_cid` continuity copy. Each is
validated against gtag.js's format (`<digits>.<digits>`) and its source is
stored (`client_id_source`). Session id: from `_ga_<id>` when the client id
came from `_ga`, otherwise from gtag only when gtag's own client id is the
chosen one. Never mixed across sources (`session_id_source`). Nothing is
generated.

Checkout (`frontend/tracking/ga4-identity.ts`) reads gtag with ONE shared
300 ms deadline for both values, and does not wait at all when gtag is
missing, gtag.js did not load (blocked) or gtag throws. It never rejects;
the order is placed with whatever is available, including nothing. The
values are optional, length-capped input to order.create, and a malformed
value is dropped by the schema (`.catch`). It is never a reason to refuse
an order.

## The confirmation page: per-order decision, claim, acknowledgement

`browser-claim.ts` (server) and `frontend/tracking/ga4-purchase-gate.ts`
(browser). The GA4 tag sends `purchase` only through the gate, in EVERY
mode. The Meta pixel and the `/api/track` beacon get the Purchase exactly as
before, immediately, whatever GA4 decides.

1. **Authorisation.** The confirmation page had none beyond the order id in
   its URL (`payment.verify` is public), and the order id is also the GA4 /
   Meta `transaction_id`. A per-order capability token (24 random bytes) is
   created in order.create's transaction, returned once in its response,
   kept by checkout in session + local storage next to the order's other
   confirmation state, and stored only as its SHA-256. All three endpoints
   require it; an unknown order and a wrong token get the same answer.
2. **Decision + claim** (`browserDecision`, public mutation). The server's
   CURRENT mode decides, never the mode the page was rendered in. Where a
   claim is needed it is taken atomically (one `UPDATE … WHERE
   browser_claim_id IS NULL AND <state>`), so concurrent tabs, refreshes,
   back-navigation and an old worker cannot both win. The page's one-off
   `attemptId` is the claim id: a retried request (lost answer) is granted
   again; any other attempt is refused.
3. **gtag** is called only after `send: true`.
4. **Acknowledgement** (`browserAck`): gtag's `event_callback` →
   `browser_dispatched_at` (+ the measured delay). Idempotent; a replay, a
   foreign claim id or a wrong token records nothing.

Answers: `{ send, mode: enforced | observe | legacy | none, reason, claimId? }`.
Nothing about the order is returned.

**What the claim and the acknowledgement do NOT prove.** Neither proves GA4
received the hit: gtag also calls `event_callback` when its own 2 s
`event_timeout` expires (acks of 2000 ms or more are counted as `slowAcks`).
GA4 transaction-id reconciliation is the only proof of receipt. GA4's own
transaction_id de-duplication is a secondary safeguard, never the mechanism.

**Claim before send (deliberate).** A page that dies between the claim and
the gtag call (tab closed, crash, navigation) loses that purchase: the claim
is never released or retried, because that could duplicate it. Such orders
show as `claimedNotDispatched` (claimed more than 10 min ago, no
acknowledgement).

**Latency budget (Gate 1 D1).** Browser- and shadow-rendered pages make
ONE decision request and wait at most 1.5 s. Server-rendered pages make up
to two (2.5 s each, same attempt id), because their no-answer outcome is
"do not send". The Meta pixel and beacon never wait for it.

**No answer (timeout or failure).** The page's mode flag is never a reason
to send: it can be stale (activation, rollback, rolling deployment). The
page sends only when the order's CREATION-TIME hint proves the server can
never own the purchase:

- order.create returns the mode the purchase was recorded in, which checkout
  stores with the token;
- the proof holds only for a cash-on-delivery order recorded in `browser`
  mode (no server row exists) or `shadow` mode (the server never sends
  shadow rows).

Everything else is not sent: online payments (their owner is decided only
when paid, possibly by a server-mode instance), orders recorded in server
mode, and records without a hint.

| No answer, and… | sent? | why |
|---|---|---|
| COD recorded in browser / shadow | yes | no server row, or a shadow row the server never sends |
| COD recorded in server | no | server-owned, or a fallback that needs a claim |
| online payment, any creation mode | no | owner decided at `paid`, possibly by a server instance |
| no hint | no | ownership unknown |

**Trade-off (explicit):** a decision slower than its budget can cost the
purchases in the "no" rows; it can never duplicate one with the server.
Measured, not assumed: `diagnostics.decisions` (timeout and failure rates,
p50 / p95 round trip, and what the page did).

**No token at all** (an order placed by an older checkout, with storage and
memory both unavailable): there is nothing to ask with. A server-rendered
page sends nothing; any other page sends as before (unchanged behaviour,
listed as a residual risk).

**Decision telemetry (D1):**

- **Server side:** every authorised decision increments
  `ga4_purchase_context.decision_requests` and records the last reason.
- **Client side:** the page reports, fire-and-forget, its measured round
  trip, the outcome (`answered_send`, `answered_deny`, `timeout`, `error`)
  and what it then did (`sent` / `suppressed`). The first report wins.

**Rate limits (D6)** are in-memory, per process, and on top of the global
600 / min. They are checked in this order:

1. **120 / min per IP, every call,** before any database read. Sized for
   carrier-grade NAT: Egyptian mobile carriers put many shoppers behind one
   address, and a page makes at most 4 calls per order.
2. **30 / min per IP, unauthorised calls only.** Token probers are cut off,
   but a shopper on the same carrier IP whose call authenticates is not.
3. **12 / min per order, AUTHORISED calls only.** Knowing an order id (it is
   the public transaction_id) no longer lets anyone use up that order's
   allowance and block its real confirmation page.

Over a limit → `TOO_MANY_REQUESTS`. The residual CGNAT risk: a heavy
abuser sharing a carrier IP can, for one minute, push that IP past
window 1. The page then gets no answer and follows the no-answer rule
above.

**Token lifetime (D7).** The stored token is removed as soon as the page has
no further use for it:

- after every terminal decision: refused, legacy, timeout or failure;
- after the shadow observations are issued (they keep their own copy);
- after the acknowledgement of an enforced claim.

Leftovers (gtag never called back, tab closed before the decision) are
purged after 14 days. The page emits an order's Purchase once per browser,
so a token is never needed after its decision; payment-gateway returns and
late payments find theirs (TTL).

### Decision matrix (current server mode × the order's row)

| Row | `browser` | `shadow` | `server` |
|---|---|---|---|
| not a placed purchase (pending / failed payment, cancelled) | no | no | no |
| no row (placed in browser mode / enqueue failed) | legacy send | legacy send | legacy send, unless the consent policy says no |
| historical shadow row (no owner) | legacy send | legacy send | legacy send, unless the consent policy says no |
| historical server row (no owner) | no | no | no |
| shadow-era row | legacy send | send + **observe** | one **enforced** claim (`shadow_era`), unless observed sent in shadow or consent-held |
| `browser_fallback` | one enforced claim | one enforced claim | one enforced claim (`fallback`) |
| `server`, `sent` | no | no | no |
| `server`, `sending` (in flight / crashed mid-request) | no | no | no |
| `server`, any attempt with an unknown outcome | no | no | no |
| `server`, `pending` / `failed` / `held` (not `no_browser_token`), never ambiguous | one enforced takeover (`server_row_takeover`) | one enforced takeover (`server_row_takeover`) | no (the worker owns it) |
| consent-held (server era) | no | no | no |
| already claimed by another attempt | no | no | no |

`server_row_takeover` is granted by a browser / shadow instance. That is a
rollback OR an old instance still serving during a rolling deployment, and
the row cannot tell which, so it records the granting instance's mode
(`browser_claim_mode`) instead of claiming either (D6). Atomicity is the
same in both cases.

"Legacy send" is exactly the previous behaviour: no server-side claim, and
the per-browser `tracked_purchase:<id>` marker de-duplicates. The server
never sends these orders, so no server/browser duplicate is possible.

### Shadow observations (observed only)

In shadow mode the browser sends every purchase as before. After the gtag
call the page fires `browserObserve` (`claim`, then `dispatch` from
`event_callback`) WITHOUT awaiting it; failures change nothing. They write
only `observed_claim_at` / `observed_dispatched_at` / `observed_dispatch_ms`
on post-0075 shadow rows, never the enforceable claim columns and never a
server-era row. Their only later effect: a shadow-era order observed as sent
is not sent again by a page reached after activation.

## Consent

One policy (`purchaseConsentAllows`) for both paths. GA4 row
`consent_required = false` → allowed, unknown included (unchanged). `true` →
only an explicit, unexpired grant of its category; denied and unknown are
"not granted". In server mode it applies to the worker AND the browser
fallback: consent-held orders are never handed to the browser, and the
no-row case is checked too. A consent-held server-era order is sent by
nobody in any later mode, and an owner override never bypasses it.

**Consent readiness (D4).** `GA4_CONSENT_MECHANISM_AVAILABLE`
(shared/config/ga4-purchase-owner.ts) is a code constant, `false` while no
consent UI is mounted. A test ties it to the source in both directions.

- **At boot:** `GA4_PURCHASE_OWNER=server` stays effective `shadow` while
  the GA4 row requires consent and no mechanism exists. The boot logs the
  consent policy in every mode.
- **At runtime:** the same check runs at every enqueue and every decision,
  from the GA4 row (cached for at most 60 s). Switching `consent_required`
  on after boot makes a server instance record new purchases as shadow, and
  the browser sends as before. No runtime setting or override can lift it.
- **Diagnostics:** `consent` (policy, mechanism, `serverModeWouldRunAs`,
  prospective consent-held count and %).

**Requirement conflict (reported, not silently resolved):** the browser
has never applied `consent_required`. The GA4 adapter ignores it, and the
ConsentProvider / banner is not mounted, so no shopper can currently grant
consent. Applying it to the browser in `shadow` / `browser` mode would
change existing behaviour, and with `consent_required = true` it would stop
every browser purchase. Those modes therefore keep the existing browser
behaviour; the prospective `consent_held` count in shadow diagnostics shows
the impact before any activation.

## Mode transitions

Modes are per process (env + restart). An order's path depends on the row
written at its milestone and on the CURRENT mode of the server answering:

- **browser → shadow / server:** orders placed before have no row, so the
  browser sends them as before. Online orders paid after the switch get a
  row then, with an owner from their creation-time context (or
  `missing_context`).
- **shadow → server:** the server never sends shadow-era rows; a
  confirmation page reached after the switch may claim one once (unless it
  was observed sent). A page RENDERED in shadow mode for an order placed
  after the switch asks the backend, which answers `server_owned`.
- **server → browser / shadow (rollback):** the worker stops (it is not
  started in browser mode; shadow only prepares shadow rows).
  - `sent`, `sending` and ambiguous rows are never sent by a browser.
  - A server row that provably never reached GA4 can be taken over once by
    its confirmation page (`server_row_takeover`), atomically against a
    still-running worker.
  - Rows nobody takes over are **stranded**: they are NOT sent after a
    rollback, and a later re-activation sends them only if they are still
    within GA4's 72 h window (`diagnostics.strandedServerRows`).
  - Fallback claims taken before the rollback stay taken, and their late
    acknowledgements are still recorded.

## Activation and rollback runbook (Gates 2–5)

**Shadow deployment (Gate 2, after approval):**

1. Deploy with `GA4_PURCHASE_OWNER=shadow`.
2. Confirm the boot log shows `Applied: 0075_ga4_purchase_ownership.sql`,
   `consent policy: …` and `owner=shadow`.

**Before server activation (Gate 5, separate owner approval):**

1. **Activation guard.** In diagnostics:
   - `activation.unpaidOnlineWithoutTokenNow` must be 0 (cancel abandoned
     unpaid online orders, or wait until they are paid in shadow);
   - `activation.serverReadinessNow.blockersNow` must be empty;
   - `consent.serverModeWouldRunAs` must be `server`.

   The boot log line `server-mode readiness: ok` says the same.
2. **Measurement Protocol secret (D5).** Verify it without ever displaying
   it:
   - read `diagnostics.apiSecretFingerprint` (the first 16 hex of the
     SHA-256 of the stored secret);
   - in GA4 → Admin → Data streams → the stream → Measurement Protocol API
     secrets, copy the secret value and hash it locally (no echo to logs or
     shell history):
     `node -e "process.stdin.once('data',d=>console.log(require('crypto').createHash('sha256').update(String(d).trim()).digest('hex').slice(0,16)))"`;
   - paste the value on stdin. The two fingerprints must match.
   - The measurement id (`pixel_id`) must be that same stream's id.
   - Never paste either secret into a report, ticket, chat or log.
3. Set `GA4_PURCHASE_OWNER=server` and restart. The log must say
   `owner=server` and must NOT say `activation guard blocks it`. Any later
   `server mode blocked at runtime (…)` line means a GA4 row change has
   put new purchases back in shadow: fix the row, or roll back.

**First 24 h after activation:**

- Watch these every hour: `strandedServerRows`, `pendingOrSending`,
  `sentByServer`, `claims`, `dispatchAcks`, `claimedNotDispatched`,
  `decisions`.
- An HTTP 2xx from `/mp/collect` is NOT proof of receipt. GA4 answers 2xx
  even to malformed hits.
- **Reconcile within 24 h:**
  - export GA4's purchase `transaction_id`s for the window;
  - match them 1:1 against `order.id`s of placed purchases (COD
    `not_required`, online `paid`, not cancelled);
  - classify each order: present once, missing, or present more than once.

**Rollback criteria** (any of these → roll back, then investigate):

- **duplicates:** any order present more than once in GA4;
- **missing:** missing purchases exceed the shadow-period browser baseline
  by more than 2 percentage points (a missing rate measurably worse than
  before);
- **delivery:** `failed` server rows with HTTP 4xx, or `ambiguousRows`
  growing hour over hour;
- **decision timeouts:** `decisions.timeoutRate` above 5 % (fallback
  purchases being lost).

**Rollback procedure (D3):**

1. **Drain first, unless GA4 delivery itself is the incident.** Wait until
   `strandedServerRows.replayEligible` and `pendingOrSending` reach 0 while
   the worker is still running (normally under a minute). There is
   deliberately no drain mode: draining means waiting before the switch.
2. Set `GA4_PURCHASE_OWNER=shadow` (preferred: keeps observations) or
   `browser`, and restart. The worker stops at once.
3. Read `strandedServerRows`:
   - `replayEligible` are sent only on a later re-activation within 72 h;
   - `ambiguousNeverBrowser` are never handed to a browser automatically;
   - `expired72h` can no longer be delivered by anyone.
   - Report the counts; do not hand-edit rows.
4. Takeovers during the window show in `serverRowTakeovers` with the
   granting instance's mode.

## Server activation guard (Gate 1 D2 + D4, N1)

`GA4_PURCHASE_OWNER=server` becomes effective only if, at boot:

1. readiness passes (0069 + 0075, trigger included);
2. NO payable online order lacks a browser token. "Payable" means a non-COD
   order whose payment is not `paid` / `refunded` and that is not cancelled.
   There is **no lookback**, because `payment.createSession` lets any such
   order be paid later, however old;
3. the GA4 row can deliver (N1). Each failure is its own blocker:

   | Blocker | Meaning |
   |---|---|
   | `ga4_config_missing` | no GA4 row exists |
   | `ga4_disabled` | the row is disabled |
   | `ga4_measurement_id_invalid` | the measurement id is not `G-` + 4–20 alphanumerics |
   | `ga4_api_secret_missing` | the Measurement Protocol API secret is empty |
   | `ga4_config_check_failed` | the row could not be read (fail closed) |

   The secret is reduced to a boolean in SQL at boot; it is never read
   into a log or a diagnostic;
4. consent is not required, or a consent mechanism exists.

**At runtime (N1, same rule as D4).** Conditions 3 and 4 are re-evaluated
from the GA4 row (cache ≤ 60 s):

- **at every enqueue:** the config read has its own savepoint, so a failed
  read still records the purchase, as shadow;
- **at every confirmation-page decision:** a failed read counts as "cannot
  deliver";
- **on every worker tick (15 s):** the worker also refuses to send while
  the row is missing / disabled / without a secret / with an invalid
  measurement id, without burning attempts.

While any of them fails, a server instance records new purchases as
**shadow** rows and answers decisions as shadow: the browser sends every
purchase exactly as before.

- **Pending server rows** stranded by the break can be taken over once by
  their own confirmation page (`server_row_takeover`, granted in mode
  `shadow`). Rows nobody takes over stay `pending` and are sent once the
  configuration is fixed, inside GA4's 72 h window.
- **Logs:** transitions are logged once each way (`server mode blocked at
  runtime (…)` / `server mode readiness restored`).
- **SSR flags:** pages rendered by a server instance get
  `ga4PurchaseMode: shadow` / `ga4BrowserPurchase: true` until a
  verification finds no blocker. They also do before any verification has
  happened in the process (fail closed).
- **Diagnostics:** `activation.serverReadinessNow` (`blockersNow`, the row's
  flags, the last runtime check) and `activation.bootGuard.ga4Config` show
  it. They hold flags only, never the secret.

Otherwise the effective mode is `shadow` and the blockers are logged
(`activation guard blocks it (…)`) and shown in
`diagnostics.activation.bootGuard`, alongside the live count
`unpaidOnlineWithoutTokenNow`. Clear the blockers, then restart. A failing
guard query also keeps shadow.

**At the actual transition to `paid`** (enqueue), the same condition is
checked again for the order itself. This catches orders an older instance
created after the boot check during a rolling activation. A purchase that
would be `browser_fallback` but has no token can never be claimed. It is
written as `held / no_browser_token`, counted
(`diagnostics.activation.heldNoBrowserToken`) and never silently dropped. A
token-less order WITH a client id is server-owned and needs no token.

## When an order becomes a purchase (`eligibility.ts`)

- **COD:** at persisted creation, in the same transaction as the order insert
  (`order.create`). A later edit of a COD order never enqueues.
- **Online:** at the transition to `paid`, in the same transaction as that
  update. The writers are:
  - `applyOnlinePaymentUpdate`, used by the Paymob webhook and both
    `payment.verify` paths. Now under `SELECT … FOR UPDATE`, so racing
    callbacks are serialised.
  - the Stripe webhook (same row lock).
  - admin `editOrder`, when staff move an online order to `paid`.
- **Never:** pending, processing, failed or refunded payments; cancelled
  orders; any other update.
- **At most one row per order:** `UNIQUE(order_id)` plus
  `ON CONFLICT DO NOTHING`.

Enqueue runs in a savepoint. If it fails, only the GA4 row rolls back, and a
fixed message is logged. The order always commits. The order then shows in
the diagnostics `gapOrders` list and is **not** re-sent automatically.

## Attribution and privacy

`order.create` is the only request in an order's life that carries the
shopper's cookies; payment webhooks carry none. It stores:

- `ga_client_id` from `_ga`
- `ga_session_id` and session number from `_ga_<measurement id>` (both the
  `GS1` and `GS2` formats)
- the `_tracking_consent` decision

A value is stored only if it has exactly the shape gtag.js writes; otherwise
NULL. Nothing is generated. The tRPC context exposes only those cookies.

Payload (`payload.ts`):

- `transaction_id` = order UUID, `value` = `order.total`, `currency` = `EGP`
- items aggregated exactly like the browser purchase (test-enforced parity)
- `client_id`, `session_id`, `engagement_time_msec: 1`
- `timestamp_micros` = the milestone time
- `consent` signals only when the shopper made an explicit marketing choice

The payload contains no name, email, phone, address, IP or user agent. Logs
carry the order UUID, status codes and reason codes only, never the payload
or the URL that holds the API secret.

Since 0075:

- no valid client id from any source → owner `browser_fallback` (the
  confirmation page may claim it). It is no longer held for ever. The
  worker keeps its `held / missing_client_id` safety net only for a
  server-owned row whose context has no id (not produced by the
  ownership decision).
- the GA4 row requires consent and it isn't granted →
  `held / consent_not_granted`, owner `server`, reason `consent_held`:
  nobody sends it.

## Delivery (`worker.ts`, `transport.ts`)

**Claiming.** The worker claims due rows with `FOR UPDATE SKIP LOCKED` and a
60 s lease. It writes a fresh `claim_token` on each claim; only the holder of
that token can record the outcome. Due rows are:

- `pending` rows whose `next_attempt_at` has passed
- `sending` rows whose lease expired (a crashed worker)

**Outcomes:**

| Result | Next state |
|---|---|
| 2xx | `sent` |
| 429, 5xx, connection refused or DNS failure | retry |
| timeout, connection reset | retry, counted in `ambiguous_attempts` |
| other 4xx | `failed` |
| invalid payload | `failed` (never sent) |
| older than 71 h (GA4 accepts 72 h) | `failed / expired_72h` |

**Retries.** Backoff runs 30 s → 1 h, for at most 10 requests (about 3 h).
The body is frozen on first build, so every retry is identical.

**Missing config.** If the GA4 row is missing, disabled, or has no API secret
(`pixel_config.access_token`), the worker claims nothing, burns no attempts,
and logs why.

**Exactly-once is NOT claimed.** Delivery is at-least-once with bounded
retries. A retry after an ambiguous attempt can reach GA4 twice. Both copies
carry the same `transaction_id`, which GA4 uses to de-duplicate purchases in
processed reports (Realtime and DebugView may still show both). The exposure
is counted per row in `ambiguous_attempts`.

## Diagnostics

`pixelTracking.ga4Purchase.diagnostics` is admin-only and read-only.

0075 adds `ownership` (per mode × owner × reason: rows, confirmationSeen,
observedClaims, observedDispatches, claims, dispatchAcks,
claimedNotDispatched, slowAcks, fallbackUnclaimed1h, sentByServer, held,
failed, pendingOrSending), `identifiers` (client / session id sources by
capture mode), `historicalRows`, `serverRowTakeovers` (by granting instance
mode), and since Gate 1: `decisions` (D1), `strandedServerRows` (D3),
`consent` (D4), `activation` (D2/D4) and `apiSecretFingerprint` (D5). In increasing strength
of evidence: prospective ownership (shadow) < observed (shadow) < claimed <
acknowledged < sent by the server (2xx). None of them is GA4 receipt.

It also returns:

- counts by status and held reason
- attribution coverage: missing client id, missing session id, consent
  unknown
- age of the oldest pending row
- the number of rows with ambiguous attempts
- `gapOrders`
- shadow coverage: candidates with vs without a browser purchase beacon
- recent problems (order id and number only)

### `gapOrders` baseline and the restart caveat

An order is listed as a gap only if it was placed after the gap baseline and
has no outbox row. The baseline is the earlier of:

- the first outbox row ever written (`min(created_at)`), and
- the moment **this process** started the current shadow/server mode
  (`effectiveGa4PurchaseOwnerSince()`, set by the boot readiness check).

Orders placed before activation are never gaps (no backfill). Before
2026-11-15, an empty outbox made the first term NULL, `GREATEST` ignored it,
and every order in the window was listed.

**Restart caveat.** The second term lives in memory and resets on every boot
or redeploy. It only matters while the outbox is **completely empty**. That
is the case right after activation, or when every enqueue since activation
has failed. Orders placed before the latest restart then drop out of
`gapOrders`; orders placed after it are still listed. Once one outbox row
exists, the first term pins the baseline and restarts change nothing. If
`gapOrders` is empty but orders exist, check `byStatus` too: an outbox with
zero rows while orders are being placed in shadow/server mode is itself the
failure signal.

## Not done here (owner decisions)

- No refund events on cancellation.
- No historical backfill.
- No release of consent-`held` rows.
- No sending of `pending` server rows after a rollback to `browser`, except
  by their own confirmation page (above).
