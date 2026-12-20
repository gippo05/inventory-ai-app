import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DrizzleCatalogRepositoryFactory, TransactionBoundCatalogCommerceReaderFactory, asBundleId, asProductId } from "../../src/modules/catalog";
import {
  DrizzleInventoryRepositoryFactory, FULFILL_AVAILABLE_OPERATION_MARKER, InventoryCommerceWriterError,
  TransactionBoundInventoryCommerceWriterFactory, asStockMovementId,
  type InventoryCommerceWriterFactory, type InventoryRepositoryFactory,
} from "../../src/modules/inventory";
import {
  COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, CompletePhysicalSale, CompletePhysicalSaleError,
  DrizzleSalesRepositoryFactory, SalesRepositoryError,
  type CompletePhysicalSaleCommand, type SalesRepositoryFactory,
} from "../../src/modules/sales";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import { withTransactionContext } from "../../src/shared/infrastructure/database/transaction-manager";
import { Money } from "../../src/shared/primitives/money";
import { TransactionCommitError, TransactionScopeError, type TransactionContext, type TransactionManager } from "../../src/shared/primitives/transaction";
import { ReturnsFixture, type ReturnTenant, type TestRole } from "./fixtures/returns-fixture";

interface MarkerSnapshot { readonly sales: string; readonly inventory: string; readonly xactId: string }
interface MarkerProbe extends MarkerSnapshot { readonly phase: string }
interface SaleBuildOptions {
  readonly role?: TestRole;
  readonly actorOverride?: ReturnTenant["actors"]["MANAGER"];
  readonly transactions?: TransactionManager;
  readonly salesRepos?: SalesRepositoryFactory;
  readonly writers?: InventoryCommerceWriterFactory;
}

const php = (minor: number | bigint) => Money.fromMinorUnits(BigInt(minor), "PHP");
const defaultSalesRepos = new DrizzleSalesRepositoryFactory();
const defaultCatalogReaders = new TransactionBoundCatalogCommerceReaderFactory(new DrizzleCatalogRepositoryFactory());
const defaultWriters = new TransactionBoundInventoryCommerceWriterFactory(new DrizzleInventoryRepositoryFactory());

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

function assertSaleFailure(caught: Error | undefined, expectedCode: CompletePhysicalSaleError["code"]): CompletePhysicalSaleError {
  expect(caught).toBeInstanceOf(CompletePhysicalSaleError);
  if (!(caught instanceof CompletePhysicalSaleError)) throw new TypeError("Expected CompletePhysicalSaleError");
  expect(caught.code).toBe(expectedCode);
  return caught;
}

function describeCommitCause(failure: CompletePhysicalSaleError) {
  expect(failure.cause).toBeInstanceOf(TransactionCommitError);
  if (!(failure.cause instanceof TransactionCommitError)) throw new TypeError("Expected TransactionCommitError");
  return { phase: failure.cause.phase, reason: failure.cause.reason, code: failure.cause.code, sqlState: postgresErrorCode(failure) ?? null };
}

function describeScopeCause(failure: CompletePhysicalSaleError) {
  expect(failure.cause).toBeInstanceOf(TransactionScopeError);
  if (!(failure.cause instanceof TransactionScopeError)) throw new TypeError("Expected TransactionScopeError");
  return { code: failure.cause.code, isCommit: failure.cause instanceof TransactionCommitError };
}

function describeWriterCause(failure: CompletePhysicalSaleError) {
  const writer = failure.cause instanceof InventoryCommerceWriterError ? failure.cause : undefined;
  return {
    code: writer?.code ?? null, transactionAborted: writer?.transactionAborted ?? null,
    isPgCause: writer?.cause instanceof postgres.PostgresError, isCommit: failure.cause instanceof TransactionCommitError,
    sqlState: postgresErrorCode(failure) ?? null,
  };
}

function buildSale(tenant: ReturnTenant, options: SaleBuildOptions = {}): CompletePhysicalSale {
  const baseCtx = tenant.context(options.role ?? "CASHIER");
  const executionContext = options.actorOverride ? { ...baseCtx, actorId: options.actorOverride } : baseCtx;
  return new CompletePhysicalSale(
    { getExecutionContext: () => Promise.resolve(executionContext) }, options.transactions ?? tenant.transactions,
    options.salesRepos ?? defaultSalesRepos, defaultCatalogReaders, options.writers ?? defaultWriters,
  );
}

function bundleSaleCommand(tenant: ReturnTenant, overrides: Partial<CompletePhysicalSaleCommand> = {}): CompletePhysicalSaleCommand {
  return {
    idempotencyKey: crypto.randomUUID(),
    lines: [{ targetType: "BUNDLE", targetId: asBundleId(tenant.bundleId), quantity: BigInt(1), selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(3000) }],
    payments: [{ method: "CASH", amount: php(3000), externalReference: null }], ...overrides,
  };
}

function productSaleCommand(tenant: ReturnTenant, quantity: bigint, overrides: Partial<CompletePhysicalSaleCommand> = {}): CompletePhysicalSaleCommand {
  return {
    idempotencyKey: crypto.randomUUID(),
    lines: [{ targetType: "PRODUCT", targetId: asProductId(tenant.productA), quantity, selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(1000) }],
    payments: [{ method: "CASH", amount: php(BigInt(1000) * quantity), externalReference: null }], ...overrides,
  };
}

async function snapshotSaleState(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const rows = await fixture.admin.sql`
    select (select count(*)::int from public.orders where business_id = ${tenant.businessId}::uuid) as orders,
      (select count(*)::int from public.order_items where business_id = ${tenant.businessId}::uuid) as items,
      (select count(*)::int from public.payments where business_id = ${tenant.businessId}::uuid) as payments,
      (select count(*)::int from public.stock_movements where business_id = ${tenant.businessId}::uuid) as movements,
      (select count(*)::int from public.outbox_events where business_id = ${tenant.businessId}::uuid) as outbox,
      (select count(*)::int from public.idempotency_records where business_id = ${tenant.businessId}::uuid) as idempotency`;
  const r = rows[0]!;
  return {
    counts: { orders: Number(r.orders), items: Number(r.items), payments: Number(r.payments), movements: Number(r.movements), outbox: Number(r.outbox), idempotency: Number(r.idempotency) },
    stockA: await tenant.stock(tenant.productA), stockB: await tenant.stock(tenant.productB),
  };
}

function createProbingSalesFactory(probes: MarkerProbe[]): SalesRepositoryFactory {
  const inner = new DrizzleSalesRepositoryFactory();
  return {
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      const createOrder = repo.createOrder.bind(repo);
      const appendOutboxEvent = repo.appendOutboxEvent.bind(repo);
      repo.createOrder = async (...args) => { probes.push({ phase: "createOrder", ...(await readMarkers(context)) }); return createOrder(...args); };
      repo.appendOutboxEvent = async (...args) => { probes.push({ phase: "appendOutboxEvent", ...(await readMarkers(context)) }); return appendOutboxEvent(...args); };
      return repo;
    },
  };
}

function createProbingWriterFactory(probes: MarkerProbe[]): InventoryCommerceWriterFactory {
  const inner = new DrizzleInventoryRepositoryFactory();
  return new TransactionBoundInventoryCommerceWriterFactory({
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      const appendStockMovement = repo.appendStockMovement.bind(repo);
      repo.appendStockMovement = async (...args) => { probes.push({ phase: "appendStockMovement", ...(await readMarkers(context)) }); return appendStockMovement(...args); };
      return repo;
    },
  });
}

function createMovementOmittedWriters(): InventoryCommerceWriterFactory {
  const inner = new DrizzleInventoryRepositoryFactory();
  return new TransactionBoundInventoryCommerceWriterFactory({
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      repo.appendStockMovement = () => Promise.resolve(asStockMovementId(crypto.randomUUID()));
      return repo;
    },
  });
}

function createStaleNestedWriters(): InventoryCommerceWriterFactory {
  const inner = new DrizzleInventoryRepositoryFactory();
  return {
    forTransaction(salesScopedTransaction) {
      const staleInventoryFactory: InventoryRepositoryFactory = { forTransaction: () => inner.forTransaction(salesScopedTransaction) };
      return new TransactionBoundInventoryCommerceWriterFactory(staleInventoryFactory).forTransaction(salesScopedTransaction);
    },
  };
}

async function withSetupFaultSchema<T>(sql: ReturnsFixture["admin"]["sql"], work: (schemaName: string) => Promise<T>): Promise<T> {
  const schemaName = `tmp_pos_fault_${crypto.randomUUID().replaceAll("-", "")}`;
  await sql.unsafe(`create schema ${schemaName}; grant usage on schema ${schemaName} to inventory_app;
    create function ${schemaName}.set_config(text, text, boolean) returns text language plpgsql as $$
    begin if $1 = 'request.inventory_internal_operation' then raise exception 'injected pos nested setup fault' using errcode = '57014'; end if;
      return pg_catalog.set_config($1, $2, $3); end; $$;
    grant execute on function ${schemaName}.set_config(text, text, boolean) to inventory_app;`);
  try { return await work(schemaName); } finally { await sql.unsafe(`drop schema if exists ${schemaName} cascade`); }
}

function createSetupFaultWriters(faultSchema: string): InventoryCommerceWriterFactory {
  const inner = new TransactionBoundInventoryCommerceWriterFactory(new DrizzleInventoryRepositoryFactory());
  return {
    forTransaction(salesScopedTransaction) {
      const writer = inner.forTransaction(salesScopedTransaction);
      return {
        fulfillAvailable: async (command) => {
          await salesScopedTransaction.query(`set local search_path = ${faultSchema}, pg_catalog, public`);
          return writer.fulfillAvailable(command);
        },
      };
    },
  };
}

function runInCashierTransaction<T>(fixture: ReturnsFixture, tenant: ReturnTenant, work: (tx: TransactionContext, bound: TransactionManager) => Promise<T>, ambient = false) {
  return fixture.runtime.sql.begin(async (client) => {
    await client.unsafe("set local role inventory_app");
    await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [tenant.actors.CASHIER]);
    if (ambient) {
      await client.unsafe("select set_config('request.sales_internal_operation', 'ambient.sales', true)");
      await client.unsafe("select set_config('request.inventory_internal_operation', 'ambient.inventory', true)");
    }
    return withTransactionContext(client, fixture.runtime.sql.options, (tx) => {
      const bound: TransactionManager = { withinTransaction: (fn) => fn(tx), withinActorTransaction: (_actor, fn) => fn(tx) };
      return work(tx, bound);
    });
  });
}

async function runHappyPathAndAmbient(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const probes: MarkerProbe[] = [];
  const cmd = bundleSaleCommand(tenant);
  const first = await buildSale(tenant, { salesRepos: createProbingSalesFactory(probes), writers: createProbingWriterFactory(probes) }).execute(cmd);
  const afterFirst = await snapshotSaleState(fixture, tenant);
  const replayProbes: MarkerProbe[] = [];
  const replay = await buildSale(tenant, { salesRepos: createProbingSalesFactory(replayProbes), writers: createProbingWriterFactory(replayProbes) }).execute(cmd);
  const afterReplay = await snapshotSaleState(fixture, tenant);
  const pooled = await fixture.runtime.sql`select coalesce(current_setting('request.sales_internal_operation', true), '') as s, coalesce(current_setting('request.inventory_internal_operation', true), '') as i`;
  const runAmbient = (saleCmd: CompletePhysicalSaleCommand) => runInCashierTransaction(fixture, tenant, async (tx, bound) => {
    const caught = await captureRejection(() => buildSale(tenant, { transactions: bound }).execute(saleCmd));
    return { caught, markers: await readMarkers(tx) };
  }, true);
  return {
    probes, first, afterFirst, replay, replayProbes, afterReplay, pooled: [pooled[0]?.s, pooled[0]?.i],
    committed: await runAmbient(productSaleCommand(tenant, BigInt(1))),
    failed: await runAmbient(productSaleCommand(tenant, BigInt(999))),
  };
}

async function runOverlappingScopeScenario(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const before = await snapshotSaleState(fixture, tenant);
  const inner = new DrizzleSalesRepositoryFactory();
  const outerCaught = await runInCashierTransaction(fixture, tenant, (outerTx, bound) => {
    const staleSalesRepos: SalesRepositoryFactory = { forTransaction: () => inner.forTransaction(outerTx) };
    return captureRejection(() => buildSale(tenant, { transactions: bound, salesRepos: staleSalesRepos }).execute(productSaleCommand(tenant, BigInt(1))));
  });
  const afterOuter = await snapshotSaleState(fixture, tenant);
  const nestedCaught = await captureRejection(() => buildSale(tenant, { writers: createStaleNestedWriters() }).execute(productSaleCommand(tenant, BigInt(2))));
  return { before, outerCaught, afterOuter, nestedCaught, afterNested: await snapshotSaleState(fixture, tenant) };
}

async function runRlsAndSetupFaultScenario(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const before = await snapshotSaleState(fixture, tenant);
  const outsider = await fixture.tenant();
  const rlsCaught = await captureRejection(() => buildSale(tenant, { actorOverride: outsider.actors.CASHIER }).execute(productSaleCommand(tenant, BigInt(1))));
  const afterRls = await snapshotSaleState(fixture, tenant);
  const faultCmd = productSaleCommand(tenant, BigInt(1), { idempotencyKey: `setup-57014-${crypto.randomUUID()}` });
  const faultCaught = await withSetupFaultSchema(fixture.admin.sql, (schemaName) =>
    captureRejection(() => buildSale(tenant, { writers: createSetupFaultWriters(schemaName) }).execute(faultCmd)),
  );
  const afterFault = await snapshotSaleState(fixture, tenant);
  const retried = await buildSale(tenant).execute(faultCmd);
  return { before, rlsCaught, afterRls, faultCaught, afterFault, retried, afterRetry: await snapshotSaleState(fixture, tenant) };
}

describe("CompletePhysicalSale & FulfillAvailable Phase 2A.5 PG17 integration", () => {
  const fixture = new ReturnsFixture();
  let tenant: ReturnTenant;
  beforeAll(() => fixture.start());
  beforeEach(async () => { tenant = await fixture.tenant(); });
  afterAll(() => fixture.close());

  it("nests CompletePhysicalSale -> FulfillAvailable in one PG txid with exact marker transitions, replay, and ambient restoration", async () => {
    const run = await runHappyPathAndAmbient(fixture, tenant);
    expect(run.probes.map((p) => [p.phase, p.sales, p.inventory])).toEqual([
      ["createOrder", COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, ""],
      ["appendStockMovement", COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, FULFILL_AVAILABLE_OPERATION_MARKER],
      ["appendStockMovement", COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, FULFILL_AVAILABLE_OPERATION_MARKER],
      ["appendOutboxEvent", COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, ""],
    ]);
    expect([new Set(run.probes.map((p) => p.xactId)).size, run.replay, run.replayProbes, run.afterReplay, run.pooled]).toEqual([1, run.first, [], run.afterFirst, ["", ""]]);
    expect([run.committed.caught, run.committed.markers.sales, run.committed.markers.inventory]).toEqual([undefined, "ambient.sales", "ambient.inventory"]);
    expect([assertSaleFailure(run.failed.caught, "INSUFFICIENT_AVAILABLE").code, run.failed.markers.sales, run.failed.markers.inventory]).toEqual(["INSUFFICIENT_AVAILABLE", "ambient.sales", "ambient.inventory"]);
  });

  it("rolls back atomically on OVERLAPPING_SCOPE outer-handle misuse in both sales and nested inventory scopes", async () => {
    const run = await runOverlappingScopeScenario(fixture, tenant);
    expect([describeScopeCause(assertSaleFailure(run.outerCaught, "PERSISTENCE_FAILED")), run.afterOuter, describeScopeCause(assertSaleFailure(run.nestedCaught, "PERSISTENCE_FAILED")), run.afterNested]).toEqual([
      { code: "OVERLAPPING_SCOPE", isCommit: false }, run.before, { code: "OVERLAPPING_SCOPE", isCommit: false }, run.before,
    ]);
  });

  it("surfaces TransactionCommitError on deferred Sprint 4G 23514 failure, rolls back all writes, and succeeds on clean retry", async () => {
    const before = await snapshotSaleState(fixture, tenant);
    const cmd = productSaleCommand(tenant, BigInt(2), { idempotencyKey: `deferred-4g-pos-${crypto.randomUUID()}` });
    const caught = await captureRejection(() => buildSale(tenant, { writers: createMovementOmittedWriters() }).execute(cmd));
    const afterFailure = await snapshotSaleState(fixture, tenant);
    const retried = await buildSale(tenant).execute(cmd);
    const afterRetry = await snapshotSaleState(fixture, tenant);
    expect([describeCommitCause(assertSaleFailure(caught, "INVALID_STATE")), afterFailure, retried.fulfillmentStatus, afterRetry.counts.orders, afterRetry.stockA.on_hand]).toEqual([
      { phase: "commit", reason: "INVALID_STATE", code: "23514", sqlState: "23514" }, before, "FULFILLED", before.counts.orders + 1, "98",
    ]);
  });

  it("preserves PG 42501 RLS cause and nested Inventory 57014 setup fault cause with transactionAborted parity, rollback, and clean retry", async () => {
    const run = await runRlsAndSetupFaultScenario(fixture, tenant);
    const rlsFailure = assertSaleFailure(run.rlsCaught, "NOT_AUTHORIZED");
    expect([rlsFailure.cause instanceof SalesRepositoryError, rlsFailure.cause instanceof TransactionCommitError, postgresErrorCode(rlsFailure), run.afterRls]).toEqual([true, false, "42501", run.before]);
    expect([describeWriterCause(assertSaleFailure(run.faultCaught, "PERSISTENCE_FAILED")), run.afterFault, run.retried.fulfillmentStatus, run.afterRetry.stockA.on_hand]).toEqual([
      { code: "PERSISTENCE_FAILED", transactionAborted: true, isPgCause: true, isCommit: false, sqlState: "57014" }, run.before, "FULFILLED", "99",
    ]);
  });
});
