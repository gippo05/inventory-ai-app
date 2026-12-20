import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  DrizzleInventoryRepositoryFactory, FULFILL_WHOLESALE_OPERATION_MARKER,
  RELEASE_WHOLESALE_OPERATION_MARKER, TransactionBoundWholesaleInventoryCommerceWriterFactory,
  WholesaleInventoryCommerceWriterError, asStockMovementId,
  type StockReservationRepositoryFactory, type WholesaleInventoryCommerceWriterFactory,
} from "../../src/modules/inventory";
import {
  CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE, CancelWholesaleOrder, CancelWholesaleOrderError,
  DrizzleSalesRepositoryFactory, FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE,
  FulfillWholesaleOrder, FulfillWholesaleOrderError, SalesRepositoryError, asOrderId,
  type OrderId, type SalesRepositoryFactory, type WholesaleOrderLifecycleErrorCode,
} from "../../src/modules/sales";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import { withTransactionContext } from "../../src/shared/infrastructure/database/transaction-manager";
import { TransactionCommitError, TransactionScopeError, type TransactionContext, type TransactionManager } from "../../src/shared/primitives/transaction";
import { ReturnsFixture, type ReturnTenant, type TestRole } from "./fixtures/returns-fixture";

interface MarkerSnapshot { readonly sales: string; readonly inventory: string; readonly xactId: string }
interface MarkerProbe extends MarkerSnapshot { readonly phase: string }
interface BuildOptions {
  readonly role?: TestRole; readonly actorOverride?: ReturnTenant["actors"]["MANAGER"];
  readonly transactions?: TransactionManager; readonly salesRepos?: SalesRepositoryFactory; readonly writers?: WholesaleInventoryCommerceWriterFactory;
}

const defaultSalesRepos = new DrizzleSalesRepositoryFactory();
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

function assertFulfillFailure(caught: Error | undefined, code: WholesaleOrderLifecycleErrorCode): FulfillWholesaleOrderError {
  expect(caught).toBeInstanceOf(FulfillWholesaleOrderError);
  if (!(caught instanceof FulfillWholesaleOrderError)) throw new TypeError("Expected FulfillWholesaleOrderError");
  expect(caught.code).toBe(code);
  return caught;
}
function assertCancelFailure(caught: Error | undefined, code: WholesaleOrderLifecycleErrorCode): CancelWholesaleOrderError {
  expect(caught).toBeInstanceOf(CancelWholesaleOrderError);
  if (!(caught instanceof CancelWholesaleOrderError)) throw new TypeError("Expected CancelWholesaleOrderError");
  expect(caught.code).toBe(code);
  return caught;
}
function describeCommitCause(failure: FulfillWholesaleOrderError) {
  expect(failure.cause).toBeInstanceOf(TransactionCommitError);
  if (!(failure.cause instanceof TransactionCommitError)) throw new TypeError("Expected TransactionCommitError");
  return { phase: failure.cause.phase, reason: failure.cause.reason, code: failure.cause.code, sqlState: postgresErrorCode(failure) ?? null };
}
function describeScopeCause(failure: FulfillWholesaleOrderError | CancelWholesaleOrderError) {
  expect(failure.cause).toBeInstanceOf(TransactionScopeError);
  if (!(failure.cause instanceof TransactionScopeError)) throw new TypeError("Expected TransactionScopeError");
  return { code: failure.cause.code, isCommit: failure.cause instanceof TransactionCommitError };
}
function describeWriterCause(failure: FulfillWholesaleOrderError) {
  const writer = failure.cause instanceof WholesaleInventoryCommerceWriterError ? failure.cause : undefined;
  return {
    code: writer?.code ?? null, transactionAborted: writer?.transactionAborted ?? null,
    isPgCause: writer?.cause instanceof postgres.PostgresError, isCommit: failure.cause instanceof TransactionCommitError,
    sqlState: postgresErrorCode(failure) ?? null,
  };
}
function buildServices(tenant: ReturnTenant, options: BuildOptions = {}) {
  const baseCtx = tenant.context(options.role ?? "MANAGER");
  const ctx = options.actorOverride ? { ...baseCtx, actorId: options.actorOverride } : baseCtx;
  const contexts = { getExecutionContext: () => Promise.resolve(ctx) };
  const tx = options.transactions ?? tenant.transactions;
  const sr = options.salesRepos ?? defaultSalesRepos;
  const wr = options.writers ?? defaultWriters;
  return { fulfill: new FulfillWholesaleOrder(contexts, tx, sr, wr), cancel: new CancelWholesaleOrder(contexts, tx, sr, wr) };
}
async function createReservedOrder(tenant: ReturnTenant, bundle: boolean): Promise<OrderId> {
  return asOrderId((await tenant.sold(BigInt(1), bundle, BigInt(0), false)).orderId);
}
async function snapshotOrderState(fixture: ReturnsFixture, tenant: ReturnTenant, orderId: OrderId) {
  const rows = await fixture.admin.sql`
    select (select fulfillment_status::text from public.orders where id = ${orderId}::uuid) as status,
      (select count(*)::int from public.stock_reservations where source_reference = ${orderId} and status = 'ACTIVE') as active_res,
      (select count(*)::int from public.stock_reservations where source_reference = ${orderId} and status = 'CONSUMED') as consumed_res,
      (select count(*)::int from public.stock_reservations where source_reference = ${orderId} and status = 'RELEASED') as released_res,
      (select count(*)::int from public.stock_movements where business_id = ${tenant.businessId}::uuid) as movements,
      (select count(*)::int from public.outbox_events where aggregate_id = ${orderId}::uuid) as outbox,
      (select count(*)::int from public.idempotency_records where business_id = ${tenant.businessId}::uuid) as idempotency`;
  const r = rows[0]!;
  return {
    status: String(r.status),
    reservations: { active: Number(r.active_res), consumed: Number(r.consumed_res), released: Number(r.released_res) },
    counts: { movements: Number(r.movements), outbox: Number(r.outbox), idempotency: Number(r.idempotency) },
    stockA: await tenant.stock(tenant.productA), stockB: await tenant.stock(tenant.productB),
  };
}
function createProbingSalesFactory(probes: MarkerProbe[]): SalesRepositoryFactory {
  const inner = new DrizzleSalesRepositoryFactory();
  return {
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      const lockOrder = repo.lockOrderForWholesale.bind(repo);
      const markFulfilled = repo.markWholesaleFulfilled.bind(repo);
      const markCancelled = repo.markWholesaleCancelled.bind(repo);
      const appendOutbox = repo.appendOutboxEvent.bind(repo);
      repo.lockOrderForWholesale = async (...a) => { probes.push({ phase: "lockOrder", ...(await readMarkers(context)) }); return lockOrder(...a); };
      repo.markWholesaleFulfilled = async (...a) => { probes.push({ phase: "markFulfilled", ...(await readMarkers(context)) }); return markFulfilled(...a); };
      repo.markWholesaleCancelled = async (...a) => { probes.push({ phase: "markCancelled", ...(await readMarkers(context)) }); return markCancelled(...a); };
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
      const appendMovement = repo.appendStockMovement.bind(repo);
      const updateStatus = repo.updateReservationStatus.bind(repo);
      repo.appendStockMovement = async (...a) => { probes.push({ phase: "appendMovement", ...(await readMarkers(context)) }); return appendMovement(...a); };
      repo.updateReservationStatus = async (...a) => { probes.push({ phase: `updateRes:${a[2]}`, ...(await readMarkers(context)) }); return updateStatus(...a); };
      return repo;
    },
  });
}
function createMovementOmittedWriters(): WholesaleInventoryCommerceWriterFactory {
  const inner = new DrizzleInventoryRepositoryFactory();
  return new TransactionBoundWholesaleInventoryCommerceWriterFactory({
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      const lockBySource = repo.lockReservationsBySource.bind(repo);
      const cached = new Map<string, Awaited<ReturnType<typeof lockBySource>>[number]>();
      repo.lockReservationsBySource = async (input) => {
        const list = await lockBySource(input);
        for (const item of list) cached.set(item.id, item);
        return list;
      };
      repo.appendStockMovement = () => Promise.resolve(asStockMovementId(crypto.randomUUID()));
      repo.updateReservationStatus = (_b, resId, status, mv) => Promise.resolve({ ...cached.get(resId)!, status, consumedStockMovementId: mv });
      return repo;
    },
  });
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
async function withSetupFaultSchema<T>(sql: ReturnsFixture["admin"]["sql"], work: (schemaName: string) => Promise<T>): Promise<T> {
  const schemaName = `tmp_ws_fault_${crypto.randomUUID().replaceAll("-", "")}`;
  await sql.unsafe(`create schema ${schemaName}; grant usage on schema ${schemaName} to inventory_app;
    create function ${schemaName}.set_config(text, text, boolean) returns text language plpgsql as $$
    begin if $1 = 'request.inventory_internal_operation' then raise exception 'injected wholesale nested setup fault' using errcode = '57014'; end if;
      return pg_catalog.set_config($1, $2, $3); end; $$;
    grant execute on function ${schemaName}.set_config(text, text, boolean) to inventory_app;`);
  try { return await work(schemaName); } finally { await sql.unsafe(`drop schema if exists ${schemaName} cascade`); }
}
function createSetupFaultWriters(faultSchema: string): WholesaleInventoryCommerceWriterFactory {
  const inner = new TransactionBoundWholesaleInventoryCommerceWriterFactory(new DrizzleInventoryRepositoryFactory());
  return {
    forTransaction(salesScopedTx) {
      const writer = inner.forTransaction(salesScopedTx);
      return {
        reserveWholesale: (cmd) => writer.reserveWholesale(cmd),
        releaseWholesaleReservations: (cmd) => writer.releaseWholesaleReservations(cmd),
        fulfillWholesaleReservations: async (cmd) => {
          await salesScopedTx.query(`set local search_path = ${faultSchema}, pg_catalog, public`);
          return writer.fulfillWholesaleReservations(cmd);
        },
      };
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
async function runLifecycleHappyPath(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const fulfillOrder = await createReservedOrder(tenant, true);
  const fulfillProbes: MarkerProbe[] = [];
  const fKey = `fulfill-${crypto.randomUUID()}`;
  const firstFulfill = await buildServices(tenant, { salesRepos: createProbingSalesFactory(fulfillProbes), writers: createProbingWriterFactory(fulfillProbes) }).fulfill.execute({ orderId: fulfillOrder, idempotencyKey: fKey });
  const afterFulfill = await snapshotOrderState(fixture, tenant, fulfillOrder);
  const fReplayProbes: MarkerProbe[] = [];
  const replayFulfill = await buildServices(tenant, { salesRepos: createProbingSalesFactory(fReplayProbes), writers: createProbingWriterFactory(fReplayProbes) }).fulfill.execute({ orderId: fulfillOrder, idempotencyKey: fKey });
  const afterFulfillReplay = await snapshotOrderState(fixture, tenant, fulfillOrder);
  const cancelOrder = await createReservedOrder(tenant, true);
  const cancelProbes: MarkerProbe[] = [];
  const cKey = `cancel-${crypto.randomUUID()}`;
  const firstCancel = await buildServices(tenant, { salesRepos: createProbingSalesFactory(cancelProbes), writers: createProbingWriterFactory(cancelProbes) }).cancel.execute({ orderId: cancelOrder, idempotencyKey: cKey });
  const cReplayProbes: MarkerProbe[] = [];
  const replayCancel = await buildServices(tenant, { salesRepos: createProbingSalesFactory(cReplayProbes), writers: createProbingWriterFactory(cReplayProbes) }).cancel.execute({ orderId: cancelOrder, idempotencyKey: cKey });
  const pooled = await fixture.runtime.sql`select coalesce(current_setting('request.sales_internal_operation', true), '') as s, coalesce(current_setting('request.inventory_internal_operation', true), '') as i`;
  const ambientOrder = await createReservedOrder(tenant, false);
  const ambientCommitted = await runInManagerTransaction(fixture, tenant, async (tx, bound) => ({
    caught: await captureRejection(() => buildServices(tenant, { transactions: bound }).cancel.execute({ orderId: ambientOrder, idempotencyKey: crypto.randomUUID() })),
    markers: await readMarkers(tx),
  }), true);
  const ambientFailed = await runInManagerTransaction(fixture, tenant, async (tx, bound) => ({
    caught: await captureRejection(() => buildServices(tenant, { transactions: bound }).fulfill.execute({ orderId: ambientOrder, idempotencyKey: crypto.randomUUID() })),
    markers: await readMarkers(tx),
  }), true);
  return {
    fulfillProbes, firstFulfill, replayFulfill, fReplayProbes, afterFulfill, afterFulfillReplay,
    cancelProbes, firstCancel, replayCancel, cReplayProbes, pooled: [pooled[0]?.s, pooled[0]?.i], ambientCommitted, ambientFailed,
  };
}
async function runOverlappingAndFaultScenarios(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const orderId = await createReservedOrder(tenant, false);
  const before = await snapshotOrderState(fixture, tenant, orderId);
  const inner = new DrizzleSalesRepositoryFactory();
  const outerCaught = await runInManagerTransaction(fixture, tenant, (outerTx, bound) =>
    captureRejection(() => buildServices(tenant, { transactions: bound, salesRepos: { forTransaction: () => inner.forTransaction(outerTx) } }).fulfill.execute({ orderId, idempotencyKey: crypto.randomUUID() })),
  );
  const afterOuter = await snapshotOrderState(fixture, tenant, orderId);
  const nestedCaught = await captureRejection(() => buildServices(tenant, { writers: createStaleNestedWriters() }).cancel.execute({ orderId, idempotencyKey: crypto.randomUUID() }));
  const afterNested = await snapshotOrderState(fixture, tenant, orderId);
  const outsider = await fixture.tenant();
  const rlsCaught = await captureRejection(() => buildServices(tenant, { actorOverride: outsider.actors.MANAGER }).fulfill.execute({ orderId, idempotencyKey: crypto.randomUUID() }));
  const afterRls = await snapshotOrderState(fixture, tenant, orderId);
  const faultCmd = { orderId, idempotencyKey: `setup-57014-${crypto.randomUUID()}` };
  const faultCaught = await withSetupFaultSchema(fixture.admin.sql, (schemaName) =>
    captureRejection(() => buildServices(tenant, { writers: createSetupFaultWriters(schemaName) }).fulfill.execute(faultCmd)),
  );
  const afterFault = await snapshotOrderState(fixture, tenant, orderId);
  const retried = await buildServices(tenant).fulfill.execute(faultCmd);
  return { before, outerCaught, afterOuter, nestedCaught, afterNested, rlsCaught, afterRls, faultCaught, afterFault, retried, afterRetry: await snapshotOrderState(fixture, tenant, orderId) };
}
async function runDeferredCommitScenario(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const orderId = await createReservedOrder(tenant, false);
  const before = await snapshotOrderState(fixture, tenant, orderId);
  const cmd = { orderId, idempotencyKey: `deferred-4g-ws-${crypto.randomUUID()}` };
  const caught = await captureRejection(() => buildServices(tenant, { writers: createMovementOmittedWriters() }).fulfill.execute(cmd));
  const afterFailure = await snapshotOrderState(fixture, tenant, orderId);
  const retried = await buildServices(tenant).fulfill.execute(cmd);
  return { before, caught, afterFailure, retried, afterRetry: await snapshotOrderState(fixture, tenant, orderId) };
}

describe("WholesaleOrderLifecycle & WholesaleReservations Phase 2A.6a PG17 integration", () => {
  const fixture = new ReturnsFixture();
  let tenant: ReturnTenant;
  beforeAll(() => fixture.start());
  beforeEach(async () => { tenant = await fixture.tenant(); });
  afterAll(() => fixture.close());

  it("nests Fulfill/Cancel -> wholesale inventory writers in one PG txid with marker transitions, replay, and ambient restoration", async () => {
    const run = await runLifecycleHappyPath(fixture, tenant);
    expect(run.fulfillProbes.map((p) => [p.phase, p.sales, p.inventory])).toEqual([
      ["lockOrder", FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, ""], ["appendMovement", FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, FULFILL_WHOLESALE_OPERATION_MARKER],
      ["updateRes:CONSUMED", FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, FULFILL_WHOLESALE_OPERATION_MARKER], ["appendMovement", FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, FULFILL_WHOLESALE_OPERATION_MARKER],
      ["updateRes:CONSUMED", FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, FULFILL_WHOLESALE_OPERATION_MARKER], ["markFulfilled", FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, ""], ["appendOutbox", FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, ""],
    ]);
    expect(run.cancelProbes.map((p) => [p.phase, p.sales, p.inventory])).toEqual([
      ["lockOrder", CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE, ""], ["updateRes:RELEASED", CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE, RELEASE_WHOLESALE_OPERATION_MARKER],
      ["updateRes:RELEASED", CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE, RELEASE_WHOLESALE_OPERATION_MARKER], ["markCancelled", CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE, ""], ["appendOutbox", CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE, ""],
    ]);
    expect([new Set(run.fulfillProbes.map((p) => p.xactId)).size, new Set(run.cancelProbes.map((p) => p.xactId)).size, run.replayFulfill, run.fReplayProbes, run.afterFulfillReplay, run.replayCancel, run.cReplayProbes, run.pooled]).toEqual([
      1, 1, run.firstFulfill, [], run.afterFulfill, run.firstCancel, [], ["", ""],
    ]);
    expect([run.ambientCommitted.caught, run.ambientCommitted.markers.sales, run.ambientCommitted.markers.inventory, assertFulfillFailure(run.ambientFailed.caught, "INVALID_FULFILLMENT_STATE").code, run.ambientFailed.markers.sales, run.ambientFailed.markers.inventory]).toEqual([
      undefined, "ambient.sales", "ambient.inventory", "INVALID_FULFILLMENT_STATE", "ambient.sales", "ambient.inventory",
    ]);
  });

  it("rolls back atomically on OVERLAPPING_SCOPE, PG 42501 RLS, and nested Inventory 57014 setup faults with clean retry", async () => {
    const run = await runOverlappingAndFaultScenarios(fixture, tenant);
    const rlsFailure = assertFulfillFailure(run.rlsCaught, "NOT_AUTHORIZED");
    expect([describeScopeCause(assertFulfillFailure(run.outerCaught, "PERSISTENCE_FAILED")), run.afterOuter, describeScopeCause(assertCancelFailure(run.nestedCaught, "PERSISTENCE_FAILED")), run.afterNested]).toEqual([
      { code: "OVERLAPPING_SCOPE", isCommit: false }, run.before, { code: "OVERLAPPING_SCOPE", isCommit: false }, run.before,
    ]);
    expect([rlsFailure.cause instanceof SalesRepositoryError, rlsFailure.cause instanceof TransactionCommitError, postgresErrorCode(rlsFailure), run.afterRls]).toEqual([true, false, "42501", run.before]);
    expect([describeWriterCause(assertFulfillFailure(run.faultCaught, "PERSISTENCE_FAILED")), run.afterFault, run.retried.fulfillmentStatus, run.afterRetry.status, run.afterRetry.stockA.on_hand]).toEqual([
      { code: "PERSISTENCE_FAILED", transactionAborted: true, isPgCause: true, isCommit: false, sqlState: "57014" }, run.before, "FULFILLED", "FULFILLED", "99",
    ]);
  });

  it("surfaces TransactionCommitError on deferred Sprint 4G 23514 failure, rolls back all writes, and succeeds on clean retry", async () => {
    const run = await runDeferredCommitScenario(fixture, tenant);
    expect([describeCommitCause(assertFulfillFailure(run.caught, "INVALID_STATE")), run.afterFailure, run.retried.fulfillmentStatus, run.afterRetry.status, run.afterRetry.reservations.consumed, run.afterRetry.stockA.on_hand, run.afterRetry.stockA.reserved]).toEqual([
      { phase: "commit", reason: "INVALID_STATE", code: "23514", sqlState: "23514" }, run.before, "FULFILLED", "FULFILLED", 1, "99", "0",
    ]);
  });
});
