import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { Effect } from "effect";
import { readFileSync } from "node:fs";
import path from "node:path";
import { v4 } from "uuid";

/**
 * GA4 purchase ownership, browser claims, shadow observations and mode
 * transitions against real Postgres (migration 0075 applied, trigger
 * included). Orders are created through the real create-order service and
 * paid through the real applyOnlinePaymentUpdate; the worker is the real
 * worker with an injected fetch — no request ever reaches Google.
 *
 * Skipped when TEST_DATABASE_URL is unset.
 */
const TEST_DB_URL = process.env.TEST_DATABASE_URL;

vi.mock("#root/backend/orders/order-emails/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#root/backend/orders/order-emails/service")>()),
  queueOrderPlacedEmails: async () => {},
}));
const describeIfDb = TEST_DB_URL ? describe : describe.skip;

type Mode = "browser" | "shadow" | "server";

describeIfDb("GA4 purchase ownership + browser claims (integration)", () => {
  let db: ReturnType<typeof import("drizzle-orm/node-postgres").drizzle>;
  let schema: typeof import("#root/shared/database/drizzle/schema");
  let createOrderModule: typeof import("#root/backend/orders/create-order/service");
  let payments: typeof import("#root/backend/payments/confirm-online-payment");
  let worker: typeof import("#root/backend/pixel-tracking/ga4-purchase/worker");
  let owner: typeof import("#root/shared/config/ga4-purchase-owner");
  let config: typeof import("#root/backend/pixel-tracking/ga4-purchase/config");
  let readiness: typeof import("#root/backend/pixel-tracking/ga4-purchase/readiness");
  let diagnostics: typeof import("#root/backend/pixel-tracking/ga4-purchase/diagnostics");
  let claims: typeof import("#root/backend/pixel-tracking/ga4-purchase/browser-claim");
  let override: typeof import("#root/backend/pixel-tracking/ga4-purchase/owner-override");
  let limits: typeof import("#root/backend/pixel-tracking/ga4-purchase/rate-limit");
  let router: typeof import("#root/backend/pixel-tracking/ga4-purchase/trpc").ga4PurchaseRouter;
  let provideDatabase: typeof import("#root/shared/trpc/server").provideDatabase;
  let EmailService: typeof import("#root/shared/email/service").EmailService;

  const TAG = "ga4own-it-";
  const MEASUREMENT_ID = "G-ITOWN1234";
  const API_SECRET = "it-own-secret-do-not-log";
  const GA = "GA1.1.2222222222.1730000000";
  const COOKIES = { _ga: GA, _ga_ITOWN1234: "GS2.1.s1731585600$o4$g1$t1731585700$j60$l0$h0" };
  let fileId: string;
  let categoryId: string;
  let productIds: string[] = [];
  let configSnapshot: Array<typeof import("#root/shared/database/drizzle/schema").pixelConfig.$inferSelect> = [];

  const stubEmail = { sendEmail: () => Effect.succeed({ success: true }) };
  type Env = import("#root/shared/database/drizzle/db").DatabaseClientService | import("#root/shared/email/service").EmailService;
  const run = <A, E>(effect: Effect.Effect<A, E, Env>) =>
    Effect.runPromise(effect.pipe(provideDatabase({ db: db as never }), Effect.provideService(EmailService, stubEmail as never)));

  type Placed = { id: string; total: string; customerEmail: string; ga4PurchaseToken: string | null; ga4PurchaseMode: string };
  const placeOrder = async (
    mode: Mode,
    over: { paymentMethod?: "cod" | "paymob"; cookies?: Record<string, string>; ga4Identity?: unknown; storageReady?: boolean } = {},
  ): Promise<Placed> => {
    owner.setEffectiveGa4PurchaseOwner(mode);
    owner.setGa4PurchaseStorageReady(over.storageReady ?? true);
    const input = createOrderModule.createOrderSchema.parse({
      customerName: "Owner Tester",
      customerEmail: `${TAG}${Date.now()}-${Math.random().toString(16).slice(2)}@example.test`,
      customerPhone: "+201000000998",
      shippingAddress: "1 Test Street",
      shippingCity: "Maadi",
      shippingState: "",
      shippingPostalCode: "",
      shippingCountry: "Egypt",
      shippingGovernorateCode: "CAI",
      items: [{ productId: productIds[0], quantity: 1 }],
      bundles: [],
      paymentMethod: over.paymentMethod ?? "cod",
      ...(over.ga4Identity !== undefined ? { ga4Identity: over.ga4Identity } : {}),
    });
    const result = await run(
      createOrderModule.createOrder(input, undefined, {
        cookies: (await import("../identifiers")).pickGa4PurchaseCookies(over.cookies ?? COOKIES),
      }),
    );
    return result as unknown as Placed;
  };

  const outboxOf = async (orderId: string) =>
    (await db.select().from(schema.ga4PurchaseOutbox).where(eq(schema.ga4PurchaseOutbox.orderId, orderId)))[0];
  const contextOf = async (orderId: string) =>
    (await db.select().from(schema.ga4PurchaseContext).where(eq(schema.ga4PurchaseContext.orderId, orderId)))[0];

  const decide = (mode: Mode, o: { id: string; ga4PurchaseToken: string | null }, attemptId: string = v4(), token?: string) =>
    claims.requestBrowserPurchaseDecision(
      db as never,
      { orderId: o.id, token: token ?? o.ga4PurchaseToken ?? "", attemptId },
      { mode, storageReady: true },
    );

  type Sent = { body: { events: Array<{ params: { transaction_id: string } }> } };
  const okFetch = (sent: Sent[]) =>
    vi.fn(async (_url: string, init: { body: string }) => {
      sent.push({ body: JSON.parse(init.body) });
      return { status: 204, ok: true };
    });
  const tick = (mode: "shadow" | "server", fetchImpl: unknown, extra: Record<string, unknown> = {}) =>
    worker.runGa4PurchaseTick({ db: db as never, owner: () => mode, fetchImpl: fetchImpl as never, ...extra });
  const sentIds = (sent: Sent[]) => sent.map((s) => s.body.events[0]!.params.transaction_id);

  const setGa4Config = async (values: Partial<typeof schema.pixelConfig.$inferInsert>) => {
    await db.update(schema.pixelConfig).set(values).where(eq(schema.pixelConfig.platform, "google_ga4"));
    config.clearGa4ServerConfigCache();
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL;
    const { drizzle } = await import("drizzle-orm/node-postgres");
    schema = await import("#root/shared/database/drizzle/schema");
    db = drizzle(TEST_DB_URL as string, { schema });
    createOrderModule = await import("#root/backend/orders/create-order/service");
    payments = await import("#root/backend/payments/confirm-online-payment");
    worker = await import("#root/backend/pixel-tracking/ga4-purchase/worker");
    owner = await import("#root/shared/config/ga4-purchase-owner");
    config = await import("#root/backend/pixel-tracking/ga4-purchase/config");
    readiness = await import("#root/backend/pixel-tracking/ga4-purchase/readiness");
    diagnostics = await import("#root/backend/pixel-tracking/ga4-purchase/diagnostics");
    claims = await import("#root/backend/pixel-tracking/ga4-purchase/browser-claim");
    override = await import("#root/backend/pixel-tracking/ga4-purchase/owner-override");
    limits = await import("#root/backend/pixel-tracking/ga4-purchase/rate-limit");
    router = (await import("#root/backend/pixel-tracking/ga4-purchase/trpc")).ga4PurchaseRouter;
    ({ provideDatabase } = await import("#root/shared/trpc/server"));
    ({ EmailService } = await import("#root/shared/email/service"));

    // Migration 0075 exactly as the boot migrator runs it (idempotent; adds the trigger push does not create).
    const { splitMigrationStatements } = await import("#root/shared/database/auto-migrate");
    const file = path.join(process.cwd(), "shared/database/migrations/0075_ga4_purchase_ownership.sql");
    for (const statement of splitMigrationStatements(readFileSync(file, "utf8"))) await db.execute(sql.raw(statement));

    const storeOwner = (await import("#root/shared/config/store")).getStoreOwnerId();
    await db.insert(schema.vendor).values({ id: storeOwner, name: `${TAG}store`, status: "active" }).onConflictDoNothing();
    const [f] = await db.insert(schema.file).values({ diskname: `${TAG}img.webp` }).returning();
    fileId = f!.id;
    const [cat] = await db.insert(schema.category).values({ name: `${TAG}cat`, slug: `${TAG}cat`, type: "general" }).returning();
    categoryId = cat!.id;
    const rows = await db
      .insert(schema.product)
      .values([{ name: `${TAG}piece`, description: "it", imageId: fileId, categoryId, price: "150.00", vendorId: storeOwner, stock: 100_000 }])
      .returning({ id: schema.product.id });
    productIds = rows.map((r) => r.id);
    await db.insert(schema.storeSettings).values({ key: "default" }).onConflictDoNothing();
    await db
      .update(schema.storeSettings)
      .set({ shippingRules: { version: 1, mode: "zones", currency: "EGP", rates: { CAI: 70 }, fallbackFee: 90 }, shippingFee: "0.00" })
      .where(eq(schema.storeSettings.key, "default"));
    configSnapshot = await db.select().from(schema.pixelConfig);
    const [ga4] = await db.select().from(schema.pixelConfig).where(eq(schema.pixelConfig.platform, "google_ga4"));
    if (!ga4) await db.insert(schema.pixelConfig).values({ platform: "google_ga4", pixelId: MEASUREMENT_ID } as never);
  });

  beforeEach(async () => {
    await setGa4Config({ pixelId: MEASUREMENT_ID, accessToken: API_SECRET, enabled: true, consentRequired: false, consentCategory: null });
    limits.resetGa4BrowserLimiters();
  });

  afterEach(() => {
    owner.setEffectiveGa4PurchaseOwner("browser");
    owner.setGa4PurchaseStorageReady(false);
  });

  afterAll(async () => {
    owner.setEffectiveGa4PurchaseOwner("browser");
    await db.delete(schema.order).where(like(schema.order.customerEmail, `${TAG}%`));
    await db.delete(schema.pixelConfig).where(eq(schema.pixelConfig.platform, "google_ga4"));
    for (const row of configSnapshot.filter((c) => c.platform === "google_ga4")) await db.insert(schema.pixelConfig).values(row);
    await db.update(schema.storeSettings).set({ shippingRules: null }).where(eq(schema.storeSettings.key, "default"));
    await db.delete(schema.product).where(inArray(schema.product.id, productIds));
    await db.delete(schema.category).where(eq(schema.category.id, categoryId));
    await db.delete(schema.file).where(eq(schema.file.id, fileId));
  });

  // ── readiness ──────────────────────────────────────────────────────────
  it("readiness requires 0069 + 0075 (columns and trigger) and passes once the migration is applied", async () => {
    expect(await readiness.checkGa4PurchaseReadiness(db as never)).toEqual({ ready: true, missing: [] });
  });

  // ── ownership at order creation ────────────────────────────────────────
  it("COD in server mode: owner decided in the order's transaction from the validated id and its source", async () => {
    const cookie = await placeOrder("server");
    expect(await contextOf(cookie.id)).toMatchObject({ gaClientId: "2222222222.1730000000", clientIdSource: "ga_cookie", sessionIdSource: "ga_session_cookie", capturedMode: "server" });
    expect(await outboxOf(cookie.id)).toMatchObject({ mode: "server", status: "pending", purchaseOwner: "server", ownerReason: "valid_client_id" });

    const gtagOnly = await placeOrder("server", { cookies: {}, ga4Identity: { gtagClientId: "333.444", gtagSessionId: "1731585999" } });
    expect(await contextOf(gtagOnly.id)).toMatchObject({ gaClientId: "333.444", clientIdSource: "gtag", gaSessionId: "1731585999", sessionIdSource: "gtag" });
    expect(await outboxOf(gtagOnly.id)).toMatchObject({ purchaseOwner: "server", status: "pending" });

    const continuity = await placeOrder("server", { cookies: {}, ga4Identity: { continuityClientId: "555.666" } });
    expect(await contextOf(continuity.id)).toMatchObject({ gaClientId: "555.666", clientIdSource: "continuity", gaSessionId: null });
    expect(await outboxOf(continuity.id)).toMatchObject({ purchaseOwner: "server" });

    const none = await placeOrder("server", { cookies: {} });
    expect(await contextOf(none.id)).toMatchObject({ gaClientId: null, clientIdSource: null });
    expect(await outboxOf(none.id)).toMatchObject({ status: "browser_fallback", purchaseOwner: "browser_fallback", ownerReason: "missing_client_id" });
  });

  it("the token is returned to checkout once; only its SHA-256 is stored", async () => {
    const o = await placeOrder("server");
    expect(o.ga4PurchaseToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const ctx = await contextOf(o.id);
    expect(ctx!.browserTokenHash).toMatch(/^[0-9a-f]{64}$/);
    const dump = JSON.stringify(await db.execute(sql`SELECT * FROM ga4_purchase_context c JOIN ga4_purchase_outbox x USING (order_id) WHERE order_id = ${o.id}::uuid`));
    expect(dump).not.toContain(o.ga4PurchaseToken!);
  });

  it("checkout without any analytics identifier, and with malformed ones, still places the order", async () => {
    for (const ga4Identity of [undefined, null, {}, { gtagClientId: 42 }, { gtagClientId: "x".repeat(500) }, "garbage", { continuityClientId: "1.2.3" }]) {
      const o = await placeOrder("server", { cookies: {}, ga4Identity });
      expect(o.id).toBeTruthy();
      expect(await contextOf(o.id)).toMatchObject({ gaClientId: null });
      expect(await outboxOf(o.id)).toMatchObject({ purchaseOwner: "browser_fallback" });
    }
  });

  it("browser mode: context + token once 0075 is in place, never an outbox row; without 0075 nothing at all", async () => {
    const ready = await placeOrder("browser", { storageReady: true });
    expect(ready.ga4PurchaseToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(await contextOf(ready.id)).toMatchObject({ capturedMode: "browser", clientIdSource: "ga_cookie" });
    expect(await outboxOf(ready.id)).toBeUndefined();
    const notReady = await placeOrder("browser", { storageReady: false });
    expect(notReady.ga4PurchaseToken).toBeNull();
    expect(await contextOf(notReady.id)).toBeUndefined();
  });

  it("shadow mode: prospective ownership recorded, status stays `shadow`, the worker sends nothing", async () => {
    const withId = await placeOrder("shadow");
    const withoutId = await placeOrder("shadow", { cookies: {} });
    expect(await outboxOf(withId.id)).toMatchObject({ mode: "shadow", status: "shadow", purchaseOwner: "server", ownerReason: "valid_client_id" });
    expect(await outboxOf(withoutId.id)).toMatchObject({ mode: "shadow", status: "shadow", purchaseOwner: "browser_fallback", ownerReason: "missing_client_id" });
    const sent: Sent[] = [];
    await tick("shadow", okFetch(sent));
    await tick("server", okFetch(sent));
    expect(sentIds(sent)).not.toContain(withId.id);
    expect(sentIds(sent)).not.toContain(withoutId.id);
  });

  it("D4: consent required + no consent mechanism → a server instance records SHADOW rows (browser sends as before, worker sends nothing)", async () => {
    await setGa4Config({ consentRequired: true, consentCategory: "analytics" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const unknown = await placeOrder("server");
    const noId = await placeOrder("server", { cookies: {} });
    expect(unknown.ga4PurchaseMode).toBe("shadow");
    expect(await outboxOf(unknown.id)).toMatchObject({ mode: "shadow", status: "shadow", purchaseOwner: "server", ownerReason: "consent_held" });
    expect(await outboxOf(noId.id)).toMatchObject({ mode: "shadow", status: "shadow", ownerReason: "consent_held" });
    const sent: Sent[] = [];
    await tick("server", okFetch(sent), { batchSize: 200 });
    expect(sentIds(sent)).not.toContain(unknown.id);
    // the server instance answers as shadow: the browser sends exactly as before
    expect(await decide("server", unknown)).toEqual({ send: true, mode: "observe", reason: "shadow_observe" });
    expect(err.mock.calls.flat().join(" ")).toContain("server mode blocked at runtime (consent_required_without_consent_mechanism)");
    owner.setEffectiveGa4PurchaseOwner("server");
    const d = await diagnostics.getGa4PurchaseDiagnostics(db as never, 1);
    expect(d.consent).toMatchObject({ required: true, mechanismAvailable: false, serverModeWouldRunAs: "shadow" });
    expect(d.consent.prospectiveConsentHeld).toBeGreaterThanOrEqual(2);
    expect(d.consent.prospectiveConsentHeldPct).toBeGreaterThan(0);
    err.mockRestore();
  });

  it("consent-held SERVER-era rows (consent decided under server mode) are sent by nobody, in every mode", async () => {
    const o = await placeOrder("browser", { storageReady: true });
    await db.insert(schema.ga4PurchaseOutbox).values({
      orderId: o.id, mode: "server", source: "order_create", status: "held", heldReason: "consent_not_granted",
      eligibleAt: new Date(), purchaseOwner: "server", ownerReason: "consent_held", ownerDecidedAt: new Date(),
    });
    for (const mode of ["server", "shadow", "browser"] as const) expect(await decide(mode, o)).toMatchObject({ send: false, reason: "consent_held" });
    const sent: Sent[] = [];
    await tick("server", okFetch(sent), { batchSize: 200 });
    expect(sentIds(sent)).not.toContain(o.id);
  });

  it("online payment: owner decided at `paid` from the creation-time context; created before 0075 → missing_context fallback", async () => {
    const online = await placeOrder("server", { paymentMethod: "paymob" });
    expect(await outboxOf(online.id)).toBeUndefined();
    expect(await decide("server", online)).toMatchObject({ send: false, reason: "not_eligible" });
    await db.update(schema.order).set({ paymentSessionId: "sess" }).where(eq(schema.order.id, online.id));
    owner.setEffectiveGa4PurchaseOwner("server");
    await payments.applyOnlinePaymentUpdate(db as never, online.id, { paymentStatus: "paid", transactionId: "t1" });
    expect(await outboxOf(online.id)).toMatchObject({ source: "payment_confirmed", purchaseOwner: "server", status: "pending" });

    // Created while storage was not ready (no context, no token), paid after
    // activation (D2, checked at the transition itself): a browser-owned
    // purchase no page can ever claim — held and counted, never silent.
    const early = await placeOrder("browser", { paymentMethod: "paymob", storageReady: false });
    owner.setEffectiveGa4PurchaseOwner("server");
    await payments.applyOnlinePaymentUpdate(db as never, early.id, { paymentStatus: "paid", transactionId: "t2" });
    expect(await outboxOf(early.id)).toMatchObject({
      purchaseOwner: "browser_fallback",
      ownerReason: "missing_context",
      status: "held",
      heldReason: "no_browser_token",
    });
    const d = await diagnostics.getGa4PurchaseDiagnostics(db as never, 1);
    expect(d.activation.heldNoBrowserToken).toBeGreaterThanOrEqual(1);
  });

  // ── authorisation ──────────────────────────────────────────────────────
  it("unauthorised: the order id (= transaction id) alone, a wrong token or another order's token grant nothing and write nothing", async () => {
    const a = await placeOrder("server", { cookies: {} });
    const b = await placeOrder("server", { cookies: {} });
    const before = await outboxOf(a.id);
    const attempts = [
      await decide("server", a, v4(), ""),
      await decide("server", a, v4(), "x".repeat(32)),
      await decide("server", a, v4(), b.ga4PurchaseToken!),
      await decide("server", { id: v4(), ga4PurchaseToken: a.ga4PurchaseToken }),
    ];
    for (const r of attempts) expect(r).toEqual({ send: false, mode: "none", reason: "unauthorized" });
    expect(await outboxOf(a.id)).toEqual(before);
    expect(await claims.acknowledgeBrowserDispatch(db as never, { orderId: a.id, token: b.ga4PurchaseToken!, claimId: v4() })).toEqual({ recorded: false });
    expect(await claims.recordShadowObservation(db as never, { orderId: a.id, token: "y".repeat(32), phase: "claim" })).toEqual({ recorded: false });
    expect(await outboxOf(a.id)).toEqual(before);
  });

  it("through the router: minimal answer only (send / mode / reason / claimId), never order data; rate-limited per order", async () => {
    owner.setEffectiveGa4PurchaseOwner("server");
    owner.setGa4PurchaseStorageReady(true);
    const o = await placeOrder("server", { cookies: {} });
    owner.setEffectiveGa4PurchaseOwner("server");
    const caller = router.createCaller({ db, ipAddress: "203.0.113.7" } as never);
    const answer = (await caller.browserDecision({ orderId: o.id, token: o.ga4PurchaseToken!, attemptId: v4() })) as unknown as { success: boolean; result: Record<string, unknown> };
    expect(answer.success).toBe(true);
    expect(Object.keys(answer.result).sort()).toEqual(["claimId", "mode", "reason", "send"]);
    expect(JSON.stringify(answer)).not.toContain(o.customerEmail);
    expect(JSON.stringify(answer)).not.toContain(o.total);
    // 12 calls per order per minute in total (decision + ack + observe), then 429.
    for (let i = 1; i < 12; i++) await caller.browserObserve({ orderId: o.id, token: o.ga4PurchaseToken!, phase: "claim" });
    await expect(caller.browserAck({ orderId: o.id, token: o.ga4PurchaseToken!, claimId: v4() })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    // unknown order through the router: same minimal refusal
    limits.ga4BrowserOrderLimiter.reset();
    const unknown = (await caller.browserDecision({ orderId: v4(), token: "z".repeat(32), attemptId: v4() })) as { result: unknown };
    expect(unknown.result).toEqual({ send: false, mode: "none", reason: "unauthorized" });
  });

  it("rate limit per IP across orders", async () => {
    const caller = router.createCaller({ db, ipAddress: "198.51.100.9" } as never);
    owner.setGa4PurchaseStorageReady(true);
    for (let i = 0; i < 30; i++) await caller.browserObserve({ orderId: v4(), token: "q".repeat(32), phase: "claim" });
    await expect(caller.browserObserve({ orderId: v4(), token: "q".repeat(32), phase: "claim" })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  // ── enforced claims (server mode) ──────────────────────────────────────
  it("browser_fallback: one claim; refresh / other tab refused; same attempt re-granted; ack once; replay ignored", async () => {
    const o = await placeOrder("server", { cookies: {} });
    const attempt = v4();
    expect(await decide("server", o, attempt)).toEqual({ send: true, mode: "enforced", reason: "claimed", claimId: attempt });
    expect(await outboxOf(o.id)).toMatchObject({ status: "browser_claimed", browserClaimId: attempt, browserClaimKind: "fallback" });
    expect(await decide("server", o, attempt)).toEqual({ send: true, mode: "enforced", reason: "claim_retry", claimId: attempt });
    expect(await decide("server", o)).toEqual({ send: false, mode: "none", reason: "already_claimed" }); // other tab / back-navigation
    expect(await claims.acknowledgeBrowserDispatch(db as never, { orderId: o.id, token: o.ga4PurchaseToken!, claimId: v4() })).toEqual({ recorded: false });
    expect(await claims.acknowledgeBrowserDispatch(db as never, { orderId: o.id, token: o.ga4PurchaseToken!, claimId: attempt, elapsedMs: 180 })).toEqual({ recorded: true });
    expect(await claims.acknowledgeBrowserDispatch(db as never, { orderId: o.id, token: o.ga4PurchaseToken!, claimId: attempt, elapsedMs: 999 })).toEqual({ recorded: false });
    const row = await outboxOf(o.id);
    expect(row).toMatchObject({ status: "browser_dispatched", browserDispatchMs: 180 });
    expect(row!.browserDispatchedAt).toBeInstanceOf(Date);
    // after dispatch, even the same attempt is not re-granted
    expect(await decide("server", o, attempt)).toMatchObject({ send: false, reason: "already_claimed" });
  });

  it("concurrent claims from many tabs: exactly one is granted", async () => {
    const o = await placeOrder("server", { cookies: {} });
    const results = await Promise.all(Array.from({ length: 20 }, () => decide("server", o)));
    expect(results.filter((r) => r.send)).toHaveLength(1);
    expect(results.filter((r) => !r.send).every((r) => r.reason === "already_claimed")).toBe(true);
  });

  it("server-owned order: the page is refused (arrival recorded); the worker delivers it; the worker never touches fallback rows", async () => {
    const serverOwned = await placeOrder("server");
    const fallback = await placeOrder("server", { cookies: {} });
    expect(await decide("server", serverOwned)).toEqual({ send: false, mode: "none", reason: "server_owned" });
    expect((await outboxOf(serverOwned.id))!.confirmationSeenAt).toBeInstanceOf(Date);
    const sent: Sent[] = [];
    await tick("server", okFetch(sent));
    expect(sentIds(sent)).toContain(serverOwned.id);
    expect(sentIds(sent)).not.toContain(fallback.id);
    expect(await outboxOf(fallback.id)).toMatchObject({ status: "browser_fallback", attempts: 0 });
    expect(await decide("server", serverOwned)).toMatchObject({ send: false, reason: "server_sent" });
  });

  it("worker retries still work for server-owned rows (5xx → backoff, then sent)", async () => {
    const o = await placeOrder("server");
    const fail = vi.fn(async () => ({ status: 503, ok: false }));
    await tick("server", fail);
    expect(await outboxOf(o.id)).toMatchObject({ status: "pending", attempts: 1, lastStatusCode: 503 });
    const sent: Sent[] = [];
    await tick("server", okFetch(sent), { now: () => new Date(Date.now() + 120_000) });
    expect(sentIds(sent)).toContain(o.id);
    expect(await outboxOf(o.id)).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("claimed but never dispatched (page died between claim and gtag): never re-granted, reported separately", async () => {
    const o = await placeOrder("server", { cookies: {} });
    await decide("server", o);
    await db.execute(sql`UPDATE ga4_purchase_outbox SET browser_claimed_at = now() - interval '11 minutes' WHERE order_id = ${o.id}::uuid`);
    expect(await decide("server", o)).toMatchObject({ send: false, reason: "already_claimed" });
    owner.setEffectiveGa4PurchaseOwner("server");
    const d = await diagnostics.getGa4PurchaseDiagnostics(db as never, 1);
    const fb = d.ownership.find((r) => r.mode === "server" && r.owner === "browser_fallback" && r.reason === "missing_client_id");
    expect(fb!.claimedNotDispatched).toBeGreaterThanOrEqual(1);
    expect(fb!.claims).toBeGreaterThanOrEqual(fb!.dispatchAcks);
  });

  // ── shadow ─────────────────────────────────────────────────────────────
  it("shadow: decision is read-only; observations land only in observed_* columns and never consume a claim", async () => {
    const o = await placeOrder("shadow", { cookies: {} });
    const before = await outboxOf(o.id);
    expect(await decide("shadow", o)).toEqual({ send: true, mode: "observe", reason: "shadow_observe" });
    expect(await outboxOf(o.id)).toEqual(before); // nothing written by the decision
    expect(await claims.recordShadowObservation(db as never, { orderId: o.id, token: o.ga4PurchaseToken!, phase: "claim" })).toEqual({ recorded: true });
    expect(await claims.recordShadowObservation(db as never, { orderId: o.id, token: o.ga4PurchaseToken!, phase: "dispatch", elapsedMs: 90 })).toEqual({ recorded: true });
    const after = await outboxOf(o.id);
    expect(after).toMatchObject({ status: "shadow", browserClaimId: null, browserClaimedAt: null, browserDispatchedAt: null, observedDispatchMs: 90 });
    expect(after!.observedClaimAt).toBeInstanceOf(Date);
    expect(after!.confirmationSeenAt).toBeInstanceOf(Date);
    // A refresh in shadow still sends as before (local marker aside): observations consumed nothing.
    expect(await decide("shadow", o)).toMatchObject({ send: true, mode: "observe" });
    // Observations never touch a server-era row.
    const serverRow = await placeOrder("server", { cookies: {} });
    expect(await claims.recordShadowObservation(db as never, { orderId: serverRow.id, token: serverRow.ga4PurchaseToken!, phase: "claim" })).toEqual({ recorded: false });
    expect(await decide("server", serverRow)).toMatchObject({ send: true, mode: "enforced" });
  });

  it("shadow → server with a page from before the switch: observed-sent shadow orders are not sent again; unobserved ones get ONE claim", async () => {
    const observed = await placeOrder("shadow", { cookies: {} });
    const unobserved = await placeOrder("shadow", { cookies: {} });
    await claims.recordShadowObservation(db as never, { orderId: observed.id, token: observed.ga4PurchaseToken!, phase: "claim" });
    // switch: the server answers in server mode now
    expect(await decide("server", observed)).toMatchObject({ send: false, reason: "already_sent_in_shadow" });
    const results = await Promise.all([decide("server", unobserved), decide("server", unobserved), decide("server", unobserved)]);
    expect(results.filter((r) => r.send)).toHaveLength(1);
    expect(await outboxOf(unobserved.id)).toMatchObject({ status: "shadow", browserClaimKind: "shadow_era" });
    // the worker never sends shadow-era rows
    const sent: Sent[] = [];
    await tick("server", okFetch(sent));
    expect(sentIds(sent)).not.toContain(unobserved.id);
    // an order placed AFTER the switch is server-owned: a stale shadow page is refused by the backend
    const afterSwitch = await placeOrder("server");
    expect(await decide("server", afterSwitch)).toMatchObject({ send: false, reason: "server_owned" });
  });

  // ── rollback ───────────────────────────────────────────────────────────
  it("rollback to browser: sent → nothing; never attempted → one takeover the worker can no longer claim", async () => {
    const sentRow = await placeOrder("server");
    const waiting = await placeOrder("server");
    const sent: Sent[] = [];
    await tick("server", okFetch(sent), { batchSize: 200 });
    expect(await outboxOf(sentRow.id)).toMatchObject({ status: "sent" });
    // waiting's row is reset to "never attempted" to model rollback before its first send
    await db.execute(sql`UPDATE ga4_purchase_outbox SET status = 'pending', attempts = 0, sent_at = NULL, next_attempt_at = now() + interval '1 hour' WHERE order_id = ${waiting.id}::uuid`);
    for (const mode of ["browser", "shadow"] as const) expect(await decide(mode, sentRow)).toMatchObject({ send: false, reason: "server_sent" });
    const takeover = await decide("browser", waiting);
    expect(takeover).toMatchObject({ send: true, mode: "enforced" });
    expect(await outboxOf(waiting.id)).toMatchObject({
      status: "browser_claimed",
      browserClaimKind: "server_row_takeover",
      browserClaimMode: "browser",
      purchaseOwner: "server",
    });
    // re-activation: the worker never sends the taken-over row
    await db.execute(sql`UPDATE ga4_purchase_outbox SET next_attempt_at = now() - interval '1 minute' WHERE order_id = ${waiting.id}::uuid`);
    const later: Sent[] = [];
    await tick("server", okFetch(later), { batchSize: 200 });
    expect(sentIds(later)).not.toContain(waiting.id);
    const d = await (async () => {
      owner.setEffectiveGa4PurchaseOwner("server");
      return diagnostics.getGa4PurchaseDiagnostics(db as never, 1);
    })();
    expect(d.serverRowTakeovers.find((t) => t.grantedByMode === "browser")?.claimed).toBeGreaterThanOrEqual(1);
  });

  it("rollback while a server request is IN FLIGHT: the browser is refused, the server outcome stands", async () => {
    const o = await placeOrder("server");
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const sent: Sent[] = [];
    const slowFetch = vi.fn(async (_u: string, init: { body: string }) => {
      await gate;
      sent.push({ body: JSON.parse(init.body) });
      return { status: 204, ok: true };
    });
    const running = tick("server", slowFetch, { batchSize: 200 });
    await vi.waitFor(async () => expect((await outboxOf(o.id))!.status).toBe("sending"));
    expect(await decide("browser", o)).toMatchObject({ send: false, reason: "server_in_flight" });
    release();
    await running;
    expect(sentIds(sent)).toContain(o.id);
    expect(await decide("browser", o)).toMatchObject({ send: false, reason: "server_sent" });
  });

  it("rollback after an ambiguous attempt (timeout / crash mid-request): the browser never sends it", async () => {
    const o = await placeOrder("server");
    await db.execute(sql`UPDATE ga4_purchase_outbox SET status = 'pending', attempts = 1, ambiguous_attempts = 1 WHERE order_id = ${o.id}::uuid`);
    expect(await decide("browser", o)).toMatchObject({ send: false, reason: "server_ambiguous" });
    await db.execute(sql`UPDATE ga4_purchase_outbox SET status = 'sending', locked_until = now() - interval '1 minute' WHERE order_id = ${o.id}::uuid`);
    expect(await decide("browser", o)).toMatchObject({ send: false, reason: "server_in_flight" });
  });

  it("rollback with an in-flight fallback claim: other tabs stay refused; the late acknowledgement is still recorded", async () => {
    const o = await placeOrder("server", { cookies: {} });
    const attempt = v4();
    expect(await decide("server", o, attempt)).toMatchObject({ send: true });
    for (const mode of ["browser", "shadow", "server"] as const) expect(await decide(mode, o)).toMatchObject({ send: false, reason: "already_claimed" });
    expect(await claims.acknowledgeBrowserDispatch(db as never, { orderId: o.id, token: o.ga4PurchaseToken!, claimId: attempt })).toEqual({ recorded: true });
  });

  it("race: the worker and a rollback takeover on the same row — exactly one of them wins, every time", async () => {
    for (let i = 0; i < 8; i++) {
      const o = await placeOrder("server");
      const sent: Sent[] = [];
      const [, decision] = await Promise.all([tick("server", okFetch(sent), { batchSize: 200 }), decide("browser", o)]);
      const serverSent = sentIds(sent).includes(o.id);
      expect(Number(serverSent) + Number(decision.send)).toBe(1);
    }
  });

  // ── historical rows ────────────────────────────────────────────────────
  it("historical rows (no owner): never claimed by the worker, never claimed by a browser, never rewritten", async () => {
    const o1 = await placeOrder("browser", { storageReady: true });
    const o2 = await placeOrder("browser", { storageReady: true });
    await db.insert(schema.ga4PurchaseOutbox).values([
      { orderId: o1.id, mode: "server", source: "order_create", status: "pending", eligibleAt: new Date(), nextAttemptAt: new Date(Date.now() - 60_000) },
      { orderId: o2.id, mode: "shadow", source: "order_create", status: "shadow", eligibleAt: new Date() },
    ]);
    const before1 = await outboxOf(o1.id);
    const before2 = await outboxOf(o2.id);
    const sent: Sent[] = [];
    await tick("server", okFetch(sent), { batchSize: 200 });
    expect(sentIds(sent)).not.toContain(o1.id);
    expect(await decide("server", o1)).toMatchObject({ send: false, reason: "historical_server_row" });
    expect(await decide("browser", o1)).toMatchObject({ send: false, reason: "historical_server_row" });
    expect(await decide("server", o2)).toMatchObject({ send: true, mode: "legacy", reason: "legacy_historical" });
    expect(await claims.recordShadowObservation(db as never, { orderId: o2.id, token: o2.ga4PurchaseToken!, phase: "claim" })).toEqual({ recorded: false });
    expect(await outboxOf(o1.id)).toEqual(before1);
    expect(await outboxOf(o2.id)).toEqual(before2);
    owner.setEffectiveGa4PurchaseOwner("server");
    expect((await diagnostics.getGa4PurchaseDiagnostics(db as never, 1)).historicalRows).toBeGreaterThanOrEqual(2);
  });

  it("orders placed in browser mode (no row) are sent by the browser as before, in every mode", async () => {
    const o = await placeOrder("browser", { storageReady: true });
    for (const mode of ["browser", "shadow", "server"] as const) expect(await decide(mode, o)).toMatchObject({ send: true, mode: "legacy", reason: "legacy_unmanaged" });
  });

  // ── immutability ───────────────────────────────────────────────────────
  it("the owner is immutable: direct updates are rejected by the trigger; a taken claim can never be released or replaced", async () => {
    const o = await placeOrder("server");
    await expect(db.execute(sql`UPDATE ga4_purchase_outbox SET purchase_owner = 'browser_fallback' WHERE order_id = ${o.id}::uuid`)).rejects.toThrow();
    await expect(db.execute(sql`UPDATE ga4_purchase_outbox SET owner_reason = 'missing_client_id' WHERE order_id = ${o.id}::uuid`)).rejects.toThrow();
    const f = await placeOrder("server", { cookies: {} });
    await decide("server", f);
    await expect(db.execute(sql`UPDATE ga4_purchase_outbox SET browser_claim_id = NULL WHERE order_id = ${f.id}::uuid`)).rejects.toThrow();
    await expect(db.execute(sql`UPDATE ga4_purchase_outbox SET browser_claim_id = ${v4()}::uuid WHERE order_id = ${f.id}::uuid`)).rejects.toThrow();
    // historical rows cannot gain an owner either
    const h = await placeOrder("browser", { storageReady: true });
    await db.insert(schema.ga4PurchaseOutbox).values({ orderId: h.id, mode: "server", source: "order_create", status: "pending", eligibleAt: new Date() });
    await expect(db.execute(sql`UPDATE ga4_purchase_outbox SET purchase_owner = 'server' WHERE order_id = ${h.id}::uuid`)).rejects.toThrow();
    // the override setting never leaks out of its transaction
    const settingRows = (await db.execute(sql`SELECT coalesce(current_setting('perce.ga4_owner_override', true), '') AS setting`)).rows as Array<{ setting: string }>;
    expect(settingRows[0]?.setting).not.toBe("on");
  });

  it("explicit, logged override: allowed only before anything could have been delivered", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const o = await placeOrder("server");
    expect(await override.overrideGa4PurchaseOwner(db as never, { orderId: o.id, to: "browser_fallback", actor: "admin:ops@example.test", note: "GA4 property migration" })).toEqual({
      ok: true,
      from: "server",
      to: "browser_fallback",
    });
    expect(await outboxOf(o.id)).toMatchObject({
      purchaseOwner: "browser_fallback",
      ownerPrevious: "server",
      ownerReason: "owner_override",
      ownerOverrideBy: "admin:ops@example.test",
      ownerOverrideNote: "GA4 property migration",
      status: "browser_fallback",
    });
    expect(info.mock.calls.flat().join(" ")).toContain(`owner override: order ${o.id} server → browser_fallback`);
    expect(await decide("server", o)).toMatchObject({ send: true, mode: "enforced" });
    // claimed now → no further override
    expect(await override.overrideGa4PurchaseOwner(db as never, { orderId: o.id, to: "server", actor: "a", note: "back" })).toEqual({ ok: false, reason: "not_found_or_not_eligible" });
    // sent → refused
    const s = await placeOrder("server");
    await tick("server", okFetch([]), { batchSize: 200 });
    expect(await override.overrideGa4PurchaseOwner(db as never, { orderId: s.id, to: "browser_fallback", actor: "a", note: "x" })).toMatchObject({ ok: false });
    // consent-held → refused (an override never bypasses consent)
    await setGa4Config({ consentRequired: true, consentCategory: "analytics" });
    const c = await placeOrder("server");
    expect(await override.overrideGa4PurchaseOwner(db as never, { orderId: c.id, to: "browser_fallback", actor: "a", note: "x" })).toMatchObject({ ok: false });
    // shadow (prospective) → refused; no note → refused
    await setGa4Config({ consentRequired: false });
    const sh = await placeOrder("shadow");
    expect(await override.overrideGa4PurchaseOwner(db as never, { orderId: sh.id, to: "browser_fallback", actor: "a", note: "x" })).toMatchObject({ ok: false });
    const fb = await placeOrder("server", { cookies: {} });
    expect(await override.overrideGa4PurchaseOwner(db as never, { orderId: fb.id, to: "server", actor: "a", note: " " })).toMatchObject({ ok: false });
    info.mockRestore();
  });

  // ── duplicate prevention across every path ─────────────────────────────
  it("no order is ever granted to more than one sender across worker, tabs, refreshes and mode changes", async () => {
    const orders = [
      await placeOrder("server"),
      await placeOrder("server", { cookies: {} }),
      await placeOrder("shadow"),
      await placeOrder("shadow", { cookies: {} }),
      await placeOrder("browser", { storageReady: true }),
    ];
    const grants = new Map<string, number>();
    const add = (id: string, n: number) => grants.set(id, (grants.get(id) ?? 0) + n);
    const sent: Sent[] = [];
    // tabs in server mode, the worker, a rollback, more tabs, a re-activation
    for (const mode of ["server", "browser", "server"] as const) {
      for (const o of orders) {
        const rs = await Promise.all([decide(mode, o), decide(mode, o)]);
        add(o.id, rs.filter((r) => r.send && r.mode === "enforced" && r.reason === "claimed").length);
      }
      await tick("server", okFetch(sent), { batchSize: 200 });
    }
    for (const id of sentIds(sent)) if (grants.has(id)) add(id, 1);
    // enforced grants + server sends: at most one per order
    for (const o of orders.slice(0, 4)) expect(grants.get(o.id) ?? 0).toBeLessThanOrEqual(1);
    // the server-owned order was sent by the server exactly once and never granted to a browser
    expect(sentIds(sent).filter((id) => id === orders[0]!.id)).toHaveLength(1);
    expect(await outboxOf(orders[0]!.id)).toMatchObject({ browserClaimId: null });
  });

  // ── Gate 1 corrections ─────────────────────────────────────────────────
  it("D1: every authorised decision is counted server-side; the page's own report (incl. timeouts) is recorded once", async () => {
    const o = await placeOrder("server", { cookies: {} });
    await decide("server", o);
    await decide("server", o);
    await decide("server", o, v4(), "x".repeat(32)); // unauthorised: not counted
    expect(await contextOf(o.id)).toMatchObject({ decisionRequests: 2, decisionLastReason: "already_claimed" });
    expect((await contextOf(o.id))!.decisionFirstAt).toBeInstanceOf(Date);
    const report = (outcome: "timeout" | "answered_send", ms: number, token = o.ga4PurchaseToken!) =>
      claims.recordShadowObservation(db as never, { orderId: o.id, token, phase: "decision", elapsedMs: ms, outcome, action: "suppressed" });
    expect(await report("timeout", 1500, "y".repeat(32))).toEqual({ recorded: false });
    expect(await report("timeout", 1500)).toEqual({ recorded: true });
    expect(await report("answered_send", 40)).toEqual({ recorded: false }); // first report wins
    expect(await contextOf(o.id)).toMatchObject({ decisionClientOutcome: "timeout", decisionClientMs: 1500, decisionClientAction: "suppressed" });
    owner.setEffectiveGa4PurchaseOwner("server");
    const d = await diagnostics.getGa4PurchaseDiagnostics(db as never, 1);
    expect(d.decisions.ordersAskedServerSide).toBeGreaterThanOrEqual(1);
    expect(d.decisions.byClientOutcome.some((r) => r.outcome === "timeout" && r.action === "suppressed" && r.p95Ms === 1500)).toBe(true);
    expect(d.decisions.timeoutRate).toBeGreaterThan(0);
  });

  it("D1: order.create returns the mode the purchase was recorded in (the page's timeout hint)", async () => {
    expect((await placeOrder("browser", { storageReady: true })).ga4PurchaseMode).toBe("browser");
    expect((await placeOrder("shadow")).ga4PurchaseMode).toBe("shadow");
    expect((await placeOrder("server")).ga4PurchaseMode).toBe("server");
    expect((await placeOrder("server", { paymentMethod: "paymob" })).ga4PurchaseMode).toBe("server");
  });

  it("D1 overlapping instances: a shadow instance and a server instance answering for the same order never both grant a claim", async () => {
    // server-era fallback row: both instances use the same atomic claim
    const fb = await placeOrder("server", { cookies: {} });
    const both = await Promise.all([decide("server", fb), decide("shadow", fb), decide("browser", fb)]);
    expect(both.filter((r) => r.send)).toHaveLength(1);
    // server-owned row: the old (shadow) instance's takeover races the new instance's worker — one wins
    for (let i = 0; i < 6; i++) {
      const o = await placeOrder("server");
      const sent: Sent[] = [];
      const [, r] = await Promise.all([tick("server", okFetch(sent), { batchSize: 200 }), decide("shadow", o)]);
      expect(Number(sentIds(sent).includes(o.id)) + Number(r.send)).toBe(1);
    }
    // shadow-era row: the shadow page's observation lands first → the server instance refuses
    const sh = await placeOrder("shadow");
    expect(await decide("shadow", sh)).toMatchObject({ send: true, mode: "observe" });
    await claims.recordShadowObservation(db as never, { orderId: sh.id, token: sh.ga4PurchaseToken!, phase: "claim" });
    expect(await decide("server", sh)).toMatchObject({ send: false, reason: "already_sent_in_shadow" });
  });

  it("D2: the activation guard counts EVERY payable unpaid online order without a token — no lookback; paid / cancelled / tokened ones drop out", async () => {
    const { checkServerActivationGuard } = readiness;
    const count = async () => (await checkServerActivationGuard(db as never)).unpaidOnlineWithoutToken!;
    const base = await count();
    // pre-release order: no context at all
    const old = await placeOrder("browser", { paymentMethod: "paymob", storageReady: false });
    // a year old: still payable (payment.createSession refuses only `paid`)
    await db.execute(sql`UPDATE "order" SET created_at = now() - interval '365 days' WHERE id = ${old.id}::uuid`);
    // pre-0075 shadow context: context row without a token hash
    const shadowOld = await placeOrder("browser", { paymentMethod: "paymob", storageReady: false });
    await db.insert(schema.ga4PurchaseContext).values({ orderId: shadowOld.id, gaClientId: "1.2" });
    // failed payment: retryable, still counted
    const failed = await placeOrder("browser", { paymentMethod: "paymob", storageReady: false });
    await db.update(schema.order).set({ paymentStatus: "failed" }).where(eq(schema.order.id, failed.id));
    // tokened: not counted
    await placeOrder("server", { paymentMethod: "paymob" });
    expect(await count()).toBe(base + 3);
    expect((await checkServerActivationGuard(db as never)).blockers).toContain(`unpaid_online_orders_without_token:${base + 3}`);
    await db.update(schema.order).set({ status: "cancelled" }).where(eq(schema.order.id, failed.id));
    await db.update(schema.order).set({ paymentStatus: "paid" }).where(eq(schema.order.id, shadowOld.id));
    expect(await count()).toBe(base + 1);
    owner.setEffectiveGa4PurchaseOwner("shadow");
    expect((await diagnostics.getGa4PurchaseDiagnostics(db as never, 1)).activation.unpaidOnlineWithoutTokenNow).toBe(base + 1);
  });

  it("D2 activation race: an order an old instance created without a token after the guard ran, paid later in server mode", async () => {
    const guardBefore = (await readiness.checkServerActivationGuard(db as never)).unpaidOnlineWithoutToken!;
    const late = await placeOrder("browser", { paymentMethod: "paymob", storageReady: false, cookies: {} }); // old instance
    const lateWithId = await placeOrder("browser", { paymentMethod: "paymob", storageReady: false });
    expect((await readiness.checkServerActivationGuard(db as never)).unpaidOnlineWithoutToken).toBe(guardBefore + 2);
    owner.setEffectiveGa4PurchaseOwner("server");
    await payments.applyOnlinePaymentUpdate(db as never, late.id, { paymentStatus: "paid", transactionId: "race-1" });
    await payments.applyOnlinePaymentUpdate(db as never, lateWithId.id, { paymentStatus: "paid", transactionId: "race-2" });
    // no context at all → browser owned, unclaimable → held + counted (never silent, never sent twice)
    expect(await outboxOf(late.id)).toMatchObject({ status: "held", heldReason: "no_browser_token" });
    expect(await outboxOf(lateWithId.id)).toMatchObject({ status: "held", heldReason: "no_browser_token" });
    const sent: Sent[] = [];
    await tick("server", okFetch(sent), { batchSize: 200 });
    expect(sentIds(sent)).not.toContain(late.id);
  });

  it("D3: strandedServerRows — counts, reasons, ages, attempts and replay eligibility while the worker is stopped", async () => {
    const replayable = await placeOrder("server");
    const ambiguous = await placeOrder("server");
    const expired = await placeOrder("server");
    const failed = await placeOrder("server");
    await db.execute(sql`UPDATE ga4_purchase_outbox SET attempts = 2, ambiguous_attempts = 1 WHERE order_id = ${ambiguous.id}::uuid`);
    await db.execute(sql`UPDATE ga4_purchase_outbox SET eligible_at = now() - interval '80 hours', next_attempt_at = now() + interval '1 hour' WHERE order_id = ${expired.id}::uuid`);
    await db.execute(sql`UPDATE ga4_purchase_outbox SET status = 'failed', attempts = 10, last_error = 'attempts_exhausted:http_503' WHERE order_id = ${failed.id}::uuid`);
    owner.setEffectiveGa4PurchaseOwner("browser");
    owner.setGa4PurchaseStorageReady(true);
    const d = await diagnostics.getGa4PurchaseDiagnostics(db as never, 1);
    const st = d.strandedServerRows;
    expect(st.workerRunning).toBe(false);
    expect(st.total).toBeGreaterThanOrEqual(4);
    expect(st.replayEligible).toBeGreaterThanOrEqual(1); // replayable (+ others)
    expect(st.expired72h).toBeGreaterThanOrEqual(1);
    expect(st.ambiguousNeverBrowser).toBeGreaterThanOrEqual(1);
    const failedRow = st.byStatus.find((r) => r.status === "failed" && r.reason === "attempts_exhausted");
    expect(failedRow?.maxAttempts).toBe(10);
    expect(st.byStatus.find((r) => r.status === "pending")?.oldestAgeMinutes).toBeGreaterThanOrEqual(80 * 60 - 1);
    // ambiguous rows are never handed to a browser automatically
    expect(await decide("browser", ambiguous)).toMatchObject({ send: false, reason: "server_ambiguous" });
    expect(replayable.id).toBeTruthy();
  });

  it("D6: someone with the order id but not its token cannot use up the order's allowance; probers are cut off per IP", async () => {
    owner.setGa4PurchaseStorageReady(true);
    const o = await placeOrder("server", { cookies: {} });
    owner.setEffectiveGa4PurchaseOwner("server");
    // 60 unauthorised calls for this order from 3 IPs (≤ 30 each): all answered "unauthorized", no 429 for the order
    for (let i = 0; i < 60; i++) {
      const attacker = router.createCaller({ db, ipAddress: `192.0.2.${i % 3}` } as never);
      const r = (await attacker.browserDecision({ orderId: o.id, token: "z".repeat(32), attemptId: v4() })) as { result: { reason: string } };
      expect(r.result.reason).toBe("unauthorized");
    }
    // the real page still gets its claim
    const page = router.createCaller({ db, ipAddress: "203.0.113.50" } as never);
    const r = (await page.browserDecision({ orderId: o.id, token: o.ga4PurchaseToken!, attemptId: v4() })) as { result: { send: boolean; mode: string } };
    expect(r.result).toMatchObject({ send: true, mode: "enforced" });
    // a prober IP is cut off after 30 failures…
    const prober = router.createCaller({ db, ipAddress: "192.0.2.200" } as never);
    for (let i = 0; i < 30; i++) await prober.browserAck({ orderId: o.id, token: "w".repeat(32), claimId: v4() });
    await expect(prober.browserAck({ orderId: o.id, token: "w".repeat(32), claimId: v4() })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    // …but a shopper sharing that carrier IP who HAS the token is not blocked by the prober's failures
    const o2 = await placeOrder("server", { cookies: {} });
    owner.setEffectiveGa4PurchaseOwner("server");
    const shared = (await prober.browserDecision({ orderId: o2.id, token: o2.ga4PurchaseToken!, attemptId: v4() })) as { result: { send: boolean } };
    expect(shared.result.send).toBe(true);
  });

  // ── N1: GA4 configuration readiness at runtime ─────────────────────────
  const n1Cases: Array<[string, Partial<typeof import("#root/shared/database/drizzle/schema").pixelConfig.$inferInsert>, string]> = [
    ["disabled", { enabled: false }, "ga4_disabled"],
    ["missing API secret", { accessToken: null }, "ga4_api_secret_missing"],
    ["blank API secret", { accessToken: "   " }, "ga4_api_secret_missing"],
    ["invalid measurement id", { pixelId: "UA-123456-1" }, "ga4_measurement_id_invalid"],
  ];
  for (const [label, change, blocker] of n1Cases) {
    it(`N1: GA4 row ${label} at runtime → a server instance records SHADOW rows, the browser sends as before, the worker sends nothing; restored → server again`, async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      owner.setEffectiveGa4PurchaseOwner("server");
      await setGa4Config(change);
      const o = await placeOrder("server", { cookies: {} });
      expect(o.ga4PurchaseMode).toBe("shadow");
      expect(await outboxOf(o.id)).toMatchObject({ mode: "shadow", status: "shadow", purchaseOwner: "browser_fallback" });
      // the confirmation page is told to send exactly as before
      expect(await decide("server", o)).toEqual({ send: true, mode: "observe", reason: "shadow_observe" });
      // pages rendered now get the shadow flags
      const { readClientTrackingFlags } = await import("#root/shared/config/tracking-flags");
      owner.setEffectiveGa4PurchaseOwner("server");
      expect(readClientTrackingFlags({})).toMatchObject({ ga4BrowserPurchase: true, ga4PurchaseMode: "shadow" });
      expect(owner.ga4ServerReadinessSnapshot().blockers).toEqual([blocker]);
      expect(err.mock.calls.flat().join(" ")).toContain(`server mode blocked at runtime (${blocker})`);
      // the worker never sends with this configuration
      const sent: Sent[] = [];
      const report = await tick("server", okFetch(sent), { batchSize: 200 });
      expect(sent).toHaveLength(0);
      expect(report.skipped).toBeTruthy();
      // diagnostics: blocker and flags, never the secret
      const d = await diagnostics.getGa4PurchaseDiagnostics(db as never, 1);
      expect(d.activation.serverReadinessNow.blockersNow).toEqual([blocker]);
      expect(d.consent.serverModeWouldRunAs).toBe("shadow");
      expect(JSON.stringify(d)).not.toContain(API_SECRET);
      // restored → the next purchase is server-era again
      await setGa4Config({ pixelId: MEASUREMENT_ID, accessToken: API_SECRET, enabled: true });
      const after = await placeOrder("server");
      expect(after.ga4PurchaseMode).toBe("server");
      expect(await outboxOf(after.id)).toMatchObject({ mode: "server", status: "pending", purchaseOwner: "server" });
      expect(owner.ga4ServerReadinessSnapshot().blockers).toEqual([]);
      expect(info.mock.calls.flat().join(" ")).toContain("server mode readiness restored");
      // the purchase recorded while blocked stays browser-only: never sent by the server
      const sent2: Sent[] = [];
      await tick("server", okFetch(sent2), { batchSize: 200 });
      expect(sentIds(sent2)).not.toContain(o.id);
      expect(sentIds(sent2)).toContain(after.id);
      err.mockRestore();
      info.mockRestore();
    });
  }

  it("N1: GA4 row MISSING at runtime → shadow rows; diagnostics say ga4_config_missing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const saved = await db.select().from(schema.pixelConfig).where(eq(schema.pixelConfig.platform, "google_ga4"));
    await db.delete(schema.pixelConfig).where(eq(schema.pixelConfig.platform, "google_ga4"));
    config.clearGa4ServerConfigCache();
    try {
      const o = await placeOrder("server");
      expect(o.ga4PurchaseMode).toBe("shadow");
      expect(await outboxOf(o.id)).toMatchObject({ mode: "shadow", status: "shadow" });
      expect(await decide("server", o)).toMatchObject({ send: true, mode: "observe" });
      owner.setEffectiveGa4PurchaseOwner("server");
      const d = await diagnostics.getGa4PurchaseDiagnostics(db as never, 1);
      expect(d.activation.serverReadinessNow).toMatchObject({
        blockersNow: ["ga4_config_missing"],
        ga4Config: { present: false },
      });
      expect((await readiness.checkServerActivationGuard(db as never)).blockers).toContain("ga4_config_missing");
    } finally {
      for (const row of saved) await db.insert(schema.pixelConfig).values(row);
      config.clearGa4ServerConfigCache();
      err.mockRestore();
    }
  });

  it("N1: a GA4 row that CANNOT BE READ fails closed — the purchase is still recorded, as shadow", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const enqueue = await import("#root/backend/pixel-tracking/ga4-purchase/enqueue");
    const o = await placeOrder("browser", { storageReady: true }); // context + token, no row yet
    config.clearGa4ServerConfigCache();
    class Rollback extends Error {}
    let detail: Awaited<ReturnType<typeof enqueue.enqueueGa4PurchaseDetailedInTx>> | null = null;
    let rowInTx: unknown = null;
    await db
      .transaction(async (tx) => {
        // make the config read fail for real (transactional DDL, rolled back below)
        await tx.execute(sql`ALTER TABLE pixel_config RENAME TO pixel_config_n1_unreadable`);
        detail = await enqueue.enqueueGa4PurchaseDetailedInTx(tx as never, { orderId: o.id, source: "order_create", eligibleAt: new Date() }, "server");
        [rowInTx] = await tx.select().from(schema.ga4PurchaseOutbox).where(eq(schema.ga4PurchaseOutbox.orderId, o.id));
        throw new Rollback();
      })
      .catch((e) => {
        if (!(e instanceof Rollback)) throw e;
      });
    expect(detail).toMatchObject({ result: "enqueued", mode: "shadow" });
    expect(rowInTx).toMatchObject({ mode: "shadow", status: "shadow" });
    expect(owner.ga4ServerReadinessSnapshot().blockers).toEqual(["ga4_config_check_failed"]);
    // the decision path fails closed the same way
    const failing = { select: () => { throw new Error("read failed"); } };
    expect(await config.loadGa4ServerConfigOrNull(failing as never)).toBeNull();
    // the boot guard too
    const guard = await readiness.checkServerActivationGuard({
      execute: async (q: unknown) => {
        if (JSON.stringify(q).includes("pixel_config")) throw new Error("read failed");
        return { rows: [{ n: 0 }] };
      },
    } as never);
    expect(guard.blockers).toContain("ga4_config_check_failed");
    // the table is back
    config.clearGa4ServerConfigCache();
    expect(await config.loadGa4ServerConfig(db as never)).toMatchObject({ measurementId: MEASUREMENT_ID });
    err.mockRestore();
  });

  it("N1: a pending server row stranded by a configuration break can be taken over once by its page; the worker never sends it afterwards", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const o = await placeOrder("server");
    expect(await outboxOf(o.id)).toMatchObject({ mode: "server", status: "pending", purchaseOwner: "server" });
    await setGa4Config({ accessToken: null });
    // the worker cannot send it…
    const sent: Sent[] = [];
    expect((await tick("server", okFetch(sent), { batchSize: 200 })).skipped).toBe("no_api_secret");
    expect(await outboxOf(o.id)).toMatchObject({ status: "pending", attempts: 0 });
    // …so the server instance answers as shadow and the page takes it over (atomic)
    const r = await decide("server", o);
    expect(r).toMatchObject({ send: true, mode: "enforced", reason: "claimed" });
    expect(await outboxOf(o.id)).toMatchObject({ status: "browser_claimed", browserClaimKind: "server_row_takeover", browserClaimMode: "shadow" });
    expect(await decide("server", o)).toMatchObject({ send: false, reason: "already_claimed" });
    // config restored: the worker does not send the taken-over row
    await setGa4Config({ accessToken: API_SECRET });
    const later: Sent[] = [];
    await tick("server", okFetch(later), { batchSize: 200 });
    expect(sentIds(later)).not.toContain(o.id);
    err.mockRestore();
  });

  it("N1: worker refuses an invalid measurement id without burning attempts", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const o = await placeOrder("server");
    await setGa4Config({ pixelId: "G-" });
    const fetchImpl = vi.fn();
    expect((await tick("server", fetchImpl, { batchSize: 200 })).skipped).toBe("invalid_measurement_id");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await outboxOf(o.id)).toMatchObject({ status: "pending", attempts: 0 });
    err.mockRestore();
  });

  it("diagnostics separate prospective ownership, observations, claims, acknowledgements and server sends — no PII", async () => {
    owner.setEffectiveGa4PurchaseOwner("server");
    const d = await diagnostics.getGa4PurchaseDiagnostics(db as never, 1);
    expect(d.ownership.length).toBeGreaterThan(0);
    for (const r of d.ownership) {
      expect(r).toEqual(
        expect.objectContaining({
          mode: expect.any(String),
          owner: expect.any(String),
          reason: expect.any(String),
          confirmationSeen: expect.any(Number),
          observedClaims: expect.any(Number),
          claims: expect.any(Number),
          dispatchAcks: expect.any(Number),
          claimedNotDispatched: expect.any(Number),
          sentByServer: expect.any(Number),
        }),
      );
    }
    expect(d.identifiers.some((i) => i.clientIdSource === "ga_cookie")).toBe(true);
    expect(d.identifiers.some((i) => i.clientIdSource === "gtag")).toBe(true);
    expect(d.identifiers.some((i) => i.clientIdSource === "continuity")).toBe(true);
    expect(d.identifiers.some((i) => i.clientIdSource === null)).toBe(true);
    const shadowRows = d.ownership.filter((r) => r.mode === "shadow");
    expect(shadowRows.every((r) => r.claims === 0 || r.reason !== "")).toBe(true);
    expect(JSON.stringify(d)).not.toMatch(/@example\.test|Test Street|\+2010/);
    const leaked = await db.select({ id: schema.order.id }).from(schema.order).where(and(like(schema.order.customerEmail, `${TAG}%`)));
    expect(leaked.length).toBeGreaterThan(0);
  });
});
