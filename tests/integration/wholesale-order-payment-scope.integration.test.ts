import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DrizzleCatalogRepositoryFactory, TransactionBoundCatalogCommerceReaderFactory, asBundleId, asProductId } from "../../src/modules/catalog";
import {
  DrizzleInventoryRepositoryFactory, RESERVE_WHOLESALE_OPERATION_MARKER,
  TransactionBoundWholesaleInventoryCommerceWriterFactory, WholesaleInventoryCommerceWriterError,
  type StockReservationRepositoryFactory, type WholesaleInventoryCommerceWriterFactory,
} from "../../src/modules/inventory";
import {
  CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE, CreateWholesaleOrder, CreateWholesaleOrderError,
  DrizzleSalesRepositoryFactory, RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE, RecordOrderPayment,
  RecordOrderPaymentError, SalesRepositoryError, asOrderId,
  type CreateWholesaleOrderCommand, type SalesRepositoryFactory,
} from "../../src/modules/sales";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import { withTransactionContext } from "../../src/shared/infrastructure/database/transaction-manager";
import { Money } from "../../src/shared/primitives/money";
import { TransactionCommitError, TransactionScopeError, type TransactionContext, type TransactionManager } from "../../src/shared/primitives/transaction";
import { ReturnsFixture, type ReturnTenant, type TestRole } from "./fixtures/returns-fixture";

interface MarkerSnapshot { readonly sales: string; readonly inventory: string; readonly xactId: string }
interface MarkerProbe extends MarkerSnapshot { readonly phase: string }
interface BuildOptions {
  readonly role?: TestRole; readonly actorOverride?: ReturnTenant["actors"]["MANAGER"];
  readonly transactions?: TransactionManager; readonly salesRepos?: SalesRepositoryFactory; readonly writers?: WholesaleInventoryCommerceWriterFactory;
}

const php = (minor: number | bigint) => Money.fromMinorUnits(BigInt(minor), "PHP");
const defaultSalesRepos = new DrizzleSalesRepositoryFactory();
const defaultCatalogReaders = new TransactionBoundCatalogCommerceReaderFactory(new DrizzleCatalogRepositoryFactory());
const defaultWriters = new TransactionBoundWholesaleInventoryCommerceWriterFactory(new DrizzleInventoryRepositoryFactory());

async function readMarkers(tx: TransactionContext): Promise<MarkerSnapshot> {
  const rows = await tx.query(
    "select coalesce(current_setting('request.sales_internal_operation', true), '') as sales, coalesce(current_setting('request.inventory_internal_operation', true), '') as inventory, pg_current_xact_id()::text as xact_id",
  );
  const row = rows[0] ?? {};
  return { sales: String(row.sales ?? ""), inventory: String(row.inventory ?? ""), xactId: String(row.xact_id ?? "") };
}

async function captureRejection<T>(work: () => Promise<T>): Promise<Error | undefined> {
  try { await work(); return undefined; } catch (error) { return error instanceof Error ? error : new Error(String(error)); }
}

function describeCommitFailure(caught: Error | undefined) {
  if (!(caught instanceof CreateWholesaleOrderError) && !(caught instanceof RecordOrderPaymentError)) return null;
  if (!(caught.cause instanceof TransactionCommitError)) return null;
  return { kind: caught.name, code: caught.code, phase: caught.cause.phase, reason: caught.cause.reason, commitCode: caught.cause.code, sqlState: postgresErrorCode(caught) };
}

function describeScopeFailure(caught: Error | undefined) {
  if (!(caught instanceof CreateWholesaleOrderError) && !(caught instanceof RecordOrderPaymentError)) return null;
  const cause = caught.cause instanceof WholesaleInventoryCommerceWriterError ? caught.cause.cause : caught.cause;
  if (!(cause instanceof TransactionScopeError)) return null;
  return { kind: caught.name, code: caught.code, scopeCode: cause.code, isCommit: caught.cause instanceof TransactionCommitError };
}

function describeRlsFailure(caught: Error | undefined) {
  if (!(caught instanceof CreateWholesaleOrderError) && !(caught instanceof RecordOrderPaymentError)) return null;
  return caught.cause instanceof SalesRepositoryError ? [caught.name, caught.code, postgresErrorCode(caught)] : null;
}
const recordErrorCode = (caught: Error | undefined) => (caught instanceof RecordOrderPaymentError ? caught.code : null);

function buildServices(tenant: ReturnTenant, options: BuildOptions = {}) {
  const base = tenant.context(options.role ?? "MANAGER");
  const ctx = options.actorOverride ? { ...base, actorId: options.actorOverride } : base;
  const contexts = { getExecutionContext: () => Promise.resolve(ctx) };
  const tx = options.transactions ?? tenant.transactions;
  const salesRepos = options.salesRepos ?? defaultSalesRepos;
  return {
    create: new CreateWholesaleOrder(contexts, tx, salesRepos, defaultCatalogReaders, options.writers ?? defaultWriters),
    record: new RecordOrderPayment(contexts, tx, salesRepos),
  };
}

function sampleCreateCommand(tenant: ReturnTenant, idempotencyKey: string): CreateWholesaleOrderCommand {
  return {
    idempotencyKey, paymentTerms: "COD",
    lines: [
      { targetType: "BUNDLE", targetId: asBundleId(tenant.bundleId), quantity: BigInt(1), negotiatedBaseUnitPrice: php(2500), manualDiscountPerUnit: php(200) },
      { targetType: "PRODUCT", targetId: asProductId(tenant.productA), quantity: BigInt(2), negotiatedBaseUnitPrice: php(900) },
    ],
    payments: [{ method: "CASH", amount: php(1100), externalReference: "DEP-INT-1" }],
  };
}

async function snapshotTenant(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const rows = await fixture.admin.sql`
    select
      (select count(*)::int from public.orders where business_id = ${tenant.businessId}::uuid) as orders,
      (select count(*)::int from public.order_items where business_id = ${tenant.businessId}::uuid) as items,
      (select count(*)::int from public.payments where business_id = ${tenant.businessId}::uuid) as payments,
      (select count(*)::int from public.stock_reservations where business_id = ${tenant.businessId}::uuid and status = 'ACTIVE') as reservations,
      (select count(*)::int from public.outbox_events where business_id = ${tenant.businessId}::uuid) as outbox,
      (select count(*)::int from public.idempotency_records where business_id = ${tenant.businessId}::uuid) as idempotency`;
  const r = rows[0]!;
  return {
    orders: Number(r.orders), items: Number(r.items), payments: Number(r.payments),
    reservations: Number(r.reservations), outbox: Number(r.outbox), idempotency: Number(r.idempotency),
    stockA: await tenant.stock(tenant.productA), stockB: await tenant.stock(tenant.productB),
  };
}

function createProbingSalesFactory(probes: MarkerProbe[]): SalesRepositoryFactory {
  const inner = new DrizzleSalesRepositoryFactory();
  return {
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      const claim = repo.claimIdempotency.bind(repo);
      const createOrder = repo.createOrder.bind(repo);
      const createPayments = repo.createPayments.bind(repo);
      const lockOrder = repo.lockOrderForWholesale.bind(repo);
      const appendOutbox = repo.appendOutboxEvent.bind(repo);
      repo.claimIdempotency = async (...a) => { probes.push({ phase: "claimIdempotency", ...(await readMarkers(context)) }); return claim(...a); };
      repo.createOrder = async (...a) => { probes.push({ phase: "createOrder", ...(await readMarkers(context)) }); return createOrder(...a); };
      repo.createPayments = async (...a) => { probes.push({ phase: "createPayments", ...(await readMarkers(context)) }); return createPayments(...a); };
      repo.lockOrderForWholesale = async (...a) => { probes.push({ phase: "lockOrder", ...(await readMarkers(context)) }); return lockOrder(...a); };
      repo.appendOutboxEvent = async (...a) => { probes.push({ phase: "appendOutbox", ...(await readMarkers(context)) }); return appendOutbox(...a); };
      return repo;
    },
  };
}

function createProbingWriterFactory(probes: MarkerProbe[]): WholesaleInventoryCommerceWriterFactory {
  const inner = new DrizzleInventoryRepositoryFactory();
  return new TransactionBoundWholesaleInventoryCommerceWriterFactory({
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      const createRes = repo.createReservation.bind(repo);
      repo.createReservation = async (...a) => { probes.push({ phase: "createReservation", ...(await readMarkers(context)) }); return createRes(...a); };
      return repo;
    },
  });
}

function createDeferred4gSalesFactory(tenant: ReturnTenant): SalesRepositoryFactory {
  const inner = new DrizzleSalesRepositoryFactory();
  return {
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      const complete = repo.completeIdempotency.bind(repo);
      repo.completeIdempotency = async (...a) => {
        await complete(...a);
        await context.withOperationScope("inventory.adjust-stock", (invTx) =>
          invTx.query(
            "update public.inventory_positions set on_hand_quantity = on_hand_quantity + 1 where business_id = $1::uuid and location_id = $2::uuid and product_id = $3::uuid",
            [tenant.businessId, tenant.locationId, tenant.productA],
          ),
        );
      };
      return repo;
    },
  };
}

function createStaleNestedWriters(): WholesaleInventoryCommerceWriterFactory {
  const inner = new DrizzleInventoryRepositoryFactory();
  return {
    forTransaction(salesScopedTx) {
      const staleFactory: StockReservationRepositoryFactory = { forTransaction: () => inner.forTransaction(salesScopedTx) };
      return new TransactionBoundWholesaleInventoryCommerceWriterFactory(staleFactory).forTransaction(salesScopedTx);
    },
  };
}

function runInManagerTransaction<T>(fixture: ReturnsFixture, tenant: ReturnTenant, work: (tx: TransactionContext, bound: TransactionManager) => Promise<T>, ambient = false) {
  return fixture.runtime.sql.begin(async (client) => {
    await client.unsafe("set local role inventory_app");
    await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [tenant.actors.MANAGER]);
    if (ambient) {
      await client.unsafe("select set_config('request.sales_internal_operation', 'ambient.sales', true)");
      await client.unsafe("select set_config('request.inventory_internal_operation', 'ambient.inventory', true)");
    }
    return withTransactionContext(client, fixture.runtime.sql.options, (tx) => work(tx, { withinTransaction: (fn) => fn(tx), withinActorTransaction: (_a, fn) => fn(tx) }));
  });
}

async function runHappyPath(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const createProbes: MarkerProbe[] = [];
  const createCmd = sampleCreateCommand(tenant, `create-ws-${crypto.randomUUID()}`);
  const created = await buildServices(tenant, { salesRepos: createProbingSalesFactory(createProbes), writers: createProbingWriterFactory(createProbes) }).create.execute(createCmd);
  const afterCreate = await snapshotTenant(fixture, tenant);
  const createReplay = await buildServices(tenant).create.execute(createCmd);
  const afterCreateReplay = await snapshotTenant(fixture, tenant);

  const payProbes: MarkerProbe[] = [];
  const pay1Cmd = { orderId: created.orderId, idempotencyKey: `pay-1-${crypto.randomUUID()}`, method: "GCASH" as const, amount: php(1500), externalReference: "GC-INT-1" };
  const pay1 = await buildServices(tenant, { salesRepos: createProbingSalesFactory(payProbes) }).record.execute(pay1Cmd);
  const pay1Replay = await buildServices(tenant).record.execute(pay1Cmd);
  const pay2 = await buildServices(tenant).record.execute({ orderId: created.orderId, idempotencyKey: `pay-2-${crypto.randomUUID()}`, method: "CASH", amount: php(1500) });
  const pooled = await fixture.runtime.sql`select coalesce(current_setting('request.sales_internal_operation', true), '') as s, coalesce(current_setting('request.inventory_internal_operation', true), '') as i`;

  const ambientOk = await runInManagerTransaction(fixture, tenant, async (tx, bound) => ({
    order: await buildServices(tenant, { transactions: bound }).create.execute(sampleCreateCommand(tenant, `ambient-ok-${crypto.randomUUID()}`)),
    markers: await readMarkers(tx),
  }), true);
  const ambientFail = await runInManagerTransaction(fixture, tenant, async (tx, bound) => ({
    caught: await captureRejection(() => buildServices(tenant, { transactions: bound }).record.execute({ orderId: asOrderId(crypto.randomUUID()), idempotencyKey: crypto.randomUUID(), method: "CASH", amount: php(100) })),
    markers: await readMarkers(tx),
  }), true);
  return { createProbes, created, createReplay, afterCreate, afterCreateReplay, payProbes, pay1, pay1Replay, pay2, pooled: [pooled[0]?.s, pooled[0]?.i], ambientOk, ambientFail };
}

async function runScopeAndRlsRollbacks(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const beforeCreate = await snapshotTenant(fixture, tenant);
  const inner = new DrizzleSalesRepositoryFactory();
  const outerCreate = await runInManagerTransaction(fixture, tenant, (outerTx, bound) =>
    captureRejection(() => buildServices(tenant, { transactions: bound, salesRepos: { forTransaction: () => inner.forTransaction(outerTx) } }).create.execute(sampleCreateCommand(tenant, crypto.randomUUID()))),
  );
  const nestedCreate = await captureRejection(() => buildServices(tenant, { writers: createStaleNestedWriters() }).create.execute(sampleCreateCommand(tenant, crypto.randomUUID())));
  const outsider = await fixture.tenant();
  const rlsCreate = await captureRejection(() => buildServices(tenant, { actorOverride: outsider.actors.MANAGER }).create.execute(sampleCreateCommand(tenant, crypto.randomUUID())));
  const afterCreateFailures = await snapshotTenant(fixture, tenant);

  const created = await buildServices(tenant).create.execute(sampleCreateCommand(tenant, `pay-base-${crypto.randomUUID()}`));
  const beforePay = await snapshotTenant(fixture, tenant);
  const outerPay = await runInManagerTransaction(fixture, tenant, (outerTx, bound) =>
    captureRejection(() => buildServices(tenant, { transactions: bound, salesRepos: { forTransaction: () => inner.forTransaction(outerTx) } }).record.execute({ orderId: created.orderId, idempotencyKey: crypto.randomUUID(), method: "CASH", amount: php(500) })),
  );
  const rlsPay = await captureRejection(() => buildServices(tenant, { actorOverride: outsider.actors.MANAGER }).record.execute({ orderId: created.orderId, idempotencyKey: crypto.randomUUID(), method: "CASH", amount: php(500) }));
  const afterPayFailures = await snapshotTenant(fixture, tenant);
  return { beforeCreate, outerCreate, nestedCreate, rlsCreate, afterCreateFailures, beforePay, outerPay, rlsPay, afterPayFailures };
}

async function runDeferredCommitRollbacks(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const beforeCreate = await snapshotTenant(fixture, tenant);
  const createCmd = sampleCreateCommand(tenant, `deferred-create-${crypto.randomUUID()}`);
  const createCommitErr = await captureRejection(() => buildServices(tenant, { salesRepos: createDeferred4gSalesFactory(tenant) }).create.execute(createCmd));
  const afterCreateFail = await snapshotTenant(fixture, tenant);
  const createRetry = await buildServices(tenant).create.execute(createCmd);

  const beforePay = await snapshotTenant(fixture, tenant);
  const payCmd = { orderId: createRetry.orderId, idempotencyKey: `deferred-pay-${crypto.randomUUID()}`, method: "CASH" as const, amount: php(1000) };
  const payCommitErr = await captureRejection(() => buildServices(tenant, { salesRepos: createDeferred4gSalesFactory(tenant) }).record.execute(payCmd));
  const afterPayFail = await snapshotTenant(fixture, tenant);
  const payRetry = await buildServices(tenant).record.execute(payCmd);
  const afterPayRetry = await snapshotTenant(fixture, tenant);
  return { beforeCreate, createCommitErr, afterCreateFail, createRetry, beforePay, payCommitErr, afterPayFail, payRetry, afterPayRetry };
}

const CREATE_NS = CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE;
const PAY_NS = RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE;
const EXPECTED_CREATE_PROBES = [
  ["claimIdempotency", CREATE_NS, ""], ["createReservation", CREATE_NS, RESERVE_WHOLESALE_OPERATION_MARKER],
  ["createReservation", CREATE_NS, RESERVE_WHOLESALE_OPERATION_MARKER], ["createReservation", CREATE_NS, RESERVE_WHOLESALE_OPERATION_MARKER],
  ["createOrder", CREATE_NS, ""], ["createPayments", CREATE_NS, ""], ["appendOutbox", CREATE_NS, ""],
];
const EXPECTED_PAY_PROBES = [["claimIdempotency", PAY_NS, ""], ["lockOrder", PAY_NS, ""], ["createPayments", PAY_NS, ""], ["appendOutbox", PAY_NS, ""]];

describe("CreateWholesaleOrder & RecordOrderPayment Phase 2A.6b PG17 integration", () => {
  const fixture = new ReturnsFixture();
  let tenant: ReturnTenant;
  beforeAll(() => fixture.start());
  beforeEach(async () => { tenant = await fixture.tenant(); });
  afterAll(() => fixture.close());

  it("executes CreateWholesaleOrder -> reserveWholesale and RecordOrderPayment in single txids with marker transitions, replay, and ambient restoration", async () => {
    const run = await runHappyPath(fixture, tenant);
    expect([run.createProbes.map((p) => [p.phase, p.sales, p.inventory]), run.payProbes.map((p) => [p.phase, p.sales, p.inventory])]).toEqual([EXPECTED_CREATE_PROBES, EXPECTED_PAY_PROBES]);
    expect([
      new Set(run.createProbes.map((p) => p.xactId)).size, new Set(run.payProbes.map((p) => p.xactId)).size,
      run.created.totalAmount.minorUnits, run.created.outstandingAmount.minorUnits, run.createReplay, run.afterCreateReplay,
      run.pay1.paymentStatus, run.pay1.outstandingAmount.minorUnits, run.pay1Replay, run.pay2.paymentStatus, run.pay2.outstandingAmount.minorUnits,
      run.pooled, run.ambientOk.markers.sales, run.ambientOk.markers.inventory,
      recordErrorCode(run.ambientFail.caught), run.ambientFail.markers.sales, run.ambientFail.markers.inventory,
    ]).toEqual([
      1, 1, BigInt(4100), BigInt(3000), run.created, run.afterCreate,
      "PARTIALLY_PAID", BigInt(1500), run.pay1, "PAID", BigInt(0),
      ["", ""], "ambient.sales", "ambient.inventory", "ORDER_NOT_FOUND", "ambient.sales", "ambient.inventory",
    ]);
  });

  it("rolls back OVERLAPPING_SCOPE outer/nested handle misuse and 42501 RLS denial with unchanged DB state", async () => {
    const run = await runScopeAndRlsRollbacks(fixture, tenant);
    expect([
      describeScopeFailure(run.outerCreate), describeScopeFailure(run.nestedCreate), describeRlsFailure(run.rlsCreate), run.afterCreateFailures,
      describeScopeFailure(run.outerPay), describeRlsFailure(run.rlsPay), run.afterPayFailures,
    ]).toEqual([
      { kind: "CreateWholesaleOrderError", code: "PERSISTENCE_FAILED", scopeCode: "OVERLAPPING_SCOPE", isCommit: false },
      { kind: "CreateWholesaleOrderError", code: "PERSISTENCE_FAILED", scopeCode: "OVERLAPPING_SCOPE", isCommit: false },
      ["CreateWholesaleOrderError", "NOT_AUTHORIZED", "42501"], run.beforeCreate,
      { kind: "RecordOrderPaymentError", code: "PERSISTENCE_FAILED", scopeCode: "OVERLAPPING_SCOPE", isCommit: false },
      ["RecordOrderPaymentError", "NOT_AUTHORIZED", "42501"], run.beforePay,
    ]);
  });

  it("rolls back real deferred Sprint 4G commit-phase 23514 failures via TransactionCommitError and succeeds on clean retry", async () => {
    const run = await runDeferredCommitRollbacks(fixture, tenant);
    expect([
      describeCommitFailure(run.createCommitErr), run.afterCreateFail, run.createRetry.fulfillmentStatus,
      describeCommitFailure(run.payCommitErr), run.afterPayFail, run.payRetry.paymentStatus, run.afterPayRetry.payments, run.afterPayRetry.stockA.on_hand,
    ]).toEqual([
      { kind: "CreateWholesaleOrderError", code: "INVALID_STATE", phase: "commit", reason: "INVALID_STATE", commitCode: "23514", sqlState: "23514" },
      run.beforeCreate, "RESERVED",
      { kind: "RecordOrderPaymentError", code: "INVALID_STATE", phase: "commit", reason: "INVALID_STATE", commitCode: "23514", sqlState: "23514" },
      run.beforePay, "PARTIALLY_PAID", run.beforePay.payments + 1, "100",
    ]);
  });
});
