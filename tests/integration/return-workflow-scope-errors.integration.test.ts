import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DrizzleInventoryRepositoryFactory, InventoryReturnWriterError, TransactionBoundInventoryReturnWriterFactory, asStockMovementId, type InventoryRepositoryFactory, type InventoryReturnWriterFactory } from "../../src/modules/inventory";
import { CreateReturn, DrizzleReturnRepositoryFactory, INSPECT_RETURN_OPERATION_NAMESPACE, InspectReturn, ReceiveReturn, ReturnWorkflowError, SalesRepositoryError, type InspectReturnCommand, type ReturnRepositoryFactory } from "../../src/modules/sales";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import { withTransactionContext } from "../../src/shared/infrastructure/database/transaction-manager";
import { TransactionCommitError, TransactionScopeError, type TransactionContext, type TransactionManager } from "../../src/shared/primitives/transaction";
import { ReturnsFixture, type ReturnTenant, type TestRole } from "./fixtures/returns-fixture";

interface CommandOptions {
  readonly role?: TestRole;
  readonly actorOverride?: ReturnTenant["actors"]["MANAGER"];
  readonly transactions?: TransactionManager;
  readonly returnRepos?: ReturnRepositoryFactory;
  readonly writers?: InventoryReturnWriterFactory;
}

interface ReturnTarget {
  readonly returnId: string;
  readonly returnItemId: string;
}

async function captureRejection<T>(work: () => Promise<T>): Promise<Error | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function assertWorkflowFailure(caught: Error | undefined, expectedCode: ReturnWorkflowError["code"]): ReturnWorkflowError {
  expect(caught).toBeInstanceOf(ReturnWorkflowError);
  if (!(caught instanceof ReturnWorkflowError)) throw new TypeError("Expected ReturnWorkflowError");
  expect(caught.code).toBe(expectedCode);
  return caught;
}

function describeSalesRepoCause(failure: ReturnWorkflowError) {
  return {
    isSalesRepo: failure.cause instanceof SalesRepositoryError,
    isCommit: failure.cause instanceof TransactionCommitError,
    sqlState: postgresErrorCode(failure) ?? null,
  };
}

function describeCommitCause(failure: ReturnWorkflowError) {
  expect(failure.cause).toBeInstanceOf(TransactionCommitError);
  if (!(failure.cause instanceof TransactionCommitError)) throw new TypeError("Expected TransactionCommitError");
  return {
    phase: failure.cause.phase,
    reason: failure.cause.reason,
    code: failure.cause.code,
    sqlState: postgresErrorCode(failure) ?? null,
  };
}

function describeScopeCause(failure: ReturnWorkflowError) {
  return {
    code: failure.cause instanceof TransactionScopeError ? failure.cause.code : null,
    isCommit: failure.cause instanceof TransactionCommitError,
  };
}

function describeWriterCause(failure: ReturnWorkflowError) {
  const writer = failure.cause instanceof InventoryReturnWriterError ? failure.cause : null;
  return {
    code: writer?.code ?? null,
    transactionAborted: writer?.transactionAborted ?? null,
    isPgCause: writer?.cause instanceof postgres.PostgresError,
    isCommit: failure.cause instanceof TransactionCommitError,
    sqlState: postgresErrorCode(failure) ?? null,
  };
}

function createMovementOmittedInventoryFactory(): InventoryRepositoryFactory {
  const inner = new DrizzleInventoryRepositoryFactory();
  return {
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      repo.appendStockMovement = () => Promise.resolve(asStockMovementId(randomUUID()));
      return repo;
    },
  };
}

function createOuterHandleReturnFactory(outerTransaction: TransactionContext): ReturnRepositoryFactory {
  const inner = new DrizzleReturnRepositoryFactory();
  return { forTransaction: () => inner.forTransaction(outerTransaction) };
}

function createOuterSalesHandleWriterFactory(): InventoryReturnWriterFactory {
  const innerInventory = new DrizzleInventoryRepositoryFactory();
  return {
    forTransaction(salesScopedTransaction) {
      const staleInventoryFactory: InventoryRepositoryFactory = {
        forTransaction: () => innerInventory.forTransaction(salesScopedTransaction),
      };
      return new TransactionBoundInventoryReturnWriterFactory(staleInventoryFactory).forTransaction(salesScopedTransaction);
    },
  };
}

function createSetupFaultWriterFactory(faultSchema: string): InventoryReturnWriterFactory {
  const inner = new TransactionBoundInventoryReturnWriterFactory(new DrizzleInventoryRepositoryFactory());
  return {
    forTransaction(salesScopedTransaction) {
      const writer = inner.forTransaction(salesScopedTransaction);
      return {
        restockReturned: async (command) => {
          await salesScopedTransaction.query(`set local search_path = ${faultSchema}, pg_catalog, public`);
          return writer.restockReturned(command);
        },
      };
    },
  };
}

async function withSetupFaultSchema<T>(
  sql: ReturnsFixture["admin"]["sql"],
  work: (schemaName: string) => Promise<T>,
): Promise<T> {
  const schemaName = `tmp_scope_fault_${randomUUID().replaceAll("-", "")}`;
  await sql.unsafe(`
    create schema ${schemaName};
    grant usage on schema ${schemaName} to inventory_app;
    create function ${schemaName}.set_config(text, text, boolean)
    returns text language plpgsql as $$
    begin
      if $1 = 'request.inventory_internal_operation' then
        raise exception 'injected nested scope setup fault' using errcode = '57014';
      end if;
      return pg_catalog.set_config($1, $2, $3);
    end;
    $$;
    grant execute on function ${schemaName}.set_config(text, text, boolean) to inventory_app;
  `);
  try {
    return await work(schemaName);
  } finally {
    await sql.unsafe(`drop schema if exists ${schemaName} cascade`);
  }
}

const defaultReturnRepos = new DrizzleReturnRepositoryFactory();
const defaultWriters = new TransactionBoundInventoryReturnWriterFactory(new DrizzleInventoryRepositoryFactory());

function buildCommands(tenant: ReturnTenant, options: CommandOptions = {}) {
  const baseCtx = tenant.context(options.role ?? "MANAGER");
  const executionContext = options.actorOverride ? { ...baseCtx, actorId: options.actorOverride } : baseCtx;
  const contexts = { getExecutionContext: () => Promise.resolve(executionContext) };
  const deps = [
    contexts,
    options.transactions ?? tenant.transactions,
    options.returnRepos ?? defaultReturnRepos,
    options.writers ?? defaultWriters,
  ] as const;
  return { create: new CreateReturn(...deps), receive: new ReceiveReturn(...deps), inspect: new InspectReturn(...deps) };
}

function inspectCommand(target: ReturnTarget, overrides: Partial<InspectReturnCommand> = {}): InspectReturnCommand {
  return { returnId: target.returnId, returnItemId: target.returnItemId, sellableQuantity: BigInt(1), unsellableQuantity: BigInt(0), idempotencyKey: randomUUID(), ...overrides };
}

async function createReceivedSingleReturn(tenant: ReturnTenant) {
  const sale = await tenant.sold(BigInt(1), false);
  const created = await buildCommands(tenant, { role: "CASHIER" }).create.execute({
    orderId: sale.orderId, items: [{ orderItemId: sale.orderItemId, quantity: BigInt(1) }],
    reason: "Nested scope test return", idempotencyKey: randomUUID(),
  });
  const returnItemId = created.items[0]!.returnItemId;
  await buildCommands(tenant, { role: "CASHIER" }).receive.execute({ returnId: created.returnId, returnItemId, idempotencyKey: randomUUID() });
  return { ...sale, returnId: created.returnId, returnItemId };
}

async function readItemState(fixture: ReturnsFixture, returnItemId: string): Promise<string> {
  const rows = await fixture.admin.sql`select state from public.return_items where id = ${returnItemId}::uuid`;
  return String(rows[0]?.state ?? "");
}

async function snapshotReturn(fixture: ReturnsFixture, tenant: ReturnTenant, returnItemId: string) {
  return { counts: await tenant.counts(), stock: await tenant.stock(), state: await readItemState(fixture, returnItemId) };
}

async function runInspectFailureWithSnapshot(
  fixture: ReturnsFixture,
  tenant: ReturnTenant,
  target: ReturnTarget,
  options: CommandOptions,
  commandOverrides: Partial<InspectReturnCommand> = {},
) {
  const before = await snapshotReturn(fixture, tenant, target.returnItemId);
  const caught = await captureRejection(() => buildCommands(tenant, options).inspect.execute(inspectCommand(target, commandOverrides)));
  const after = await snapshotReturn(fixture, tenant, target.returnItemId);
  return { before, caught, after };
}

async function retryInspectAndReadState(fixture: ReturnsFixture, tenant: ReturnTenant, target: ReturnTarget, idempotencyKey: string) {
  const retried = await buildCommands(tenant).inspect.execute(inspectCommand(target, { idempotencyKey }));
  return [retried.state, await readItemState(fixture, target.returnItemId)] as const;
}

async function runPreCommitAndRetryScenario(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const received = await createReceivedSingleReturn(tenant);
  const outsider = await fixture.tenant();
  const rlsRun = await runInspectFailureWithSnapshot(fixture, tenant, received, { actorOverride: outsider.actors.MANAGER });
  const collisionKey = `outbox-23505-${randomUUID()}`;
  await fixture.admin.sql`
    insert into public.outbox_events (id, business_id, aggregate_type, aggregate_id, event_type, payload, actor_id, operation_namespace, idempotency_key)
    values (${randomUUID()}::uuid, ${tenant.businessId}::uuid, 'RETURN', ${received.orderId}::uuid, 'sales.return_inspected.v1', '{}'::jsonb, ${tenant.actors.MANAGER}::uuid, ${INSPECT_RETURN_OPERATION_NAMESPACE}, ${collisionKey})
  `;
  const conflictCaught = await captureRejection(() => buildCommands(tenant).inspect.execute(inspectCommand(received, { idempotencyKey: collisionKey })));
  const afterConflict = { stock: await tenant.stock(), state: await readItemState(fixture, received.returnItemId) };
  await fixture.admin.sql`
    delete from public.outbox_events
     where business_id = ${tenant.businessId}::uuid
       and operation_namespace = ${INSPECT_RETURN_OPERATION_NAMESPACE}
       and idempotency_key = ${collisionKey}
  `;
  const retryStates = await retryInspectAndReadState(fixture, tenant, received, collisionKey);
  return { rlsRun, conflictCaught, afterConflict, retryStates };
}

function runOuterSalesMisuse(fixture: ReturnsFixture, tenant: ReturnTenant, target: ReturnTarget) {
  return fixture.runtime.sql.begin(async (client) => {
    await client.unsafe("set local role inventory_app");
    await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [tenant.actors.MANAGER]);
    return withTransactionContext(client, fixture.runtime.sql.options, (outerTx) => {
      const bound: TransactionManager = { withinTransaction: (work) => work(outerTx), withinActorTransaction: (_actor, work) => work(outerTx) };
      return captureRejection(() => buildCommands(tenant, { transactions: bound, returnRepos: createOuterHandleReturnFactory(outerTx) }).inspect.execute(inspectCommand(target)));
    });
  });
}

describe("Return workflow & RestockReturned Phase 2A nested scope error PG17 integration", () => {
  const fixture = new ReturnsFixture();
  let tenant: ReturnTenant;

  beforeAll(() => fixture.start());
  beforeEach(async () => { tenant = await fixture.tenant(); });
  afterAll(() => fixture.close());

  it("preserves pre-commit PG 42501 RLS denial and 23505 outbox conflict causes with atomic rollback and clean retry", async () => {
    const run = await runPreCommitAndRetryScenario(fixture, tenant);
    expect(describeSalesRepoCause(assertWorkflowFailure(run.rlsRun.caught, "NOT_AUTHORIZED"))).toEqual({ isSalesRepo: true, isCommit: false, sqlState: "42501" });
    expect([run.rlsRun.before.state, run.rlsRun.after]).toEqual(["RECEIVED", { counts: run.rlsRun.before.counts, stock: run.rlsRun.before.stock, state: "RECEIVED" }]);
    expect(describeSalesRepoCause(assertWorkflowFailure(run.conflictCaught, "PERSISTENCE_FAILED"))).toEqual({ isSalesRepo: true, isCommit: false, sqlState: "23505" });
    expect(run.afterConflict).toEqual({ stock: run.rlsRun.before.stock, state: "RECEIVED" });
    expect(run.retryStates).toEqual(["INSPECTED", "INSPECTED"]);
  });

  it("distinguishes deferred Sprint 4G commit-phase 23514 failure during InspectReturn -> RestockReturned via TransactionCommitError and rolls back", async () => {
    const received = await createReceivedSingleReturn(tenant);
    const writers = new TransactionBoundInventoryReturnWriterFactory(createMovementOmittedInventoryFactory());
    const run = await runInspectFailureWithSnapshot(fixture, tenant, received, { writers }, { idempotencyKey: `deferred-4g-${randomUUID()}` });
    expect(describeCommitCause(assertWorkflowFailure(run.caught, "INVALID_STATE"))).toEqual({ phase: "commit", reason: "INVALID_STATE", code: "23514", sqlState: "23514" });
    expect([run.before.state, run.after]).toEqual(["RECEIVED", { counts: run.before.counts, stock: run.before.stock, state: "RECEIVED" }]);
  });

  it("surfaces TransactionScopeError OVERLAPPING_SCOPE with full rollback when outer handles are misused during sales or nested restock scopes", async () => {
    const received = await createReceivedSingleReturn(tenant);
    const before = await snapshotReturn(fixture, tenant, received.returnItemId);
    const outerErr = assertWorkflowFailure(await runOuterSalesMisuse(fixture, tenant, received), "PERSISTENCE_FAILED");
    expect(describeScopeCause(outerErr)).toEqual({ code: "OVERLAPPING_SCOPE", isCommit: false });
    expect([before.state, await snapshotReturn(fixture, tenant, received.returnItemId)]).toEqual(["RECEIVED", { counts: before.counts, stock: before.stock, state: "RECEIVED" }]);
    const nestedRun = await runInspectFailureWithSnapshot(fixture, tenant, received, { writers: createOuterSalesHandleWriterFactory() });
    expect(describeScopeCause(assertWorkflowFailure(nestedRun.caught, "PERSISTENCE_FAILED"))).toEqual({ code: "OVERLAPPING_SCOPE", isCommit: false });
    expect([nestedRun.before.state, nestedRun.after]).toEqual(["RECEIVED", { counts: before.counts, stock: before.stock, state: "RECEIVED" }]);
  });

  it("preserves raw PostgreSQL cause, InventoryReturnWriterError.transactionAborted parity, and real PG rollback on nested Inventory scope setup fault", async () => {
    const received = await createReceivedSingleReturn(tenant);
    const faultKey = `nested-setup-fault-${randomUUID()}`;
    const before = await snapshotReturn(fixture, tenant, received.returnItemId);
    const faultCaught = await withSetupFaultSchema(fixture.admin.sql, (faultSchema) =>
      captureRejection(() => buildCommands(tenant, { writers: createSetupFaultWriterFactory(faultSchema) }).inspect.execute(inspectCommand(received, { idempotencyKey: faultKey }))),
    );
    expect(describeWriterCause(assertWorkflowFailure(faultCaught, "PERSISTENCE_FAILED"))).toEqual({
      code: "PERSISTENCE_FAILED", transactionAborted: true, isPgCause: true, isCommit: false, sqlState: "57014",
    });
    expect([before.state, await snapshotReturn(fixture, tenant, received.returnItemId)]).toEqual(["RECEIVED", { counts: before.counts, stock: before.stock, state: "RECEIVED" }]);
    expect(await retryInspectAndReadState(fixture, tenant, received, faultKey)).toEqual(["INSPECTED", "INSPECTED"]);
  });
});
