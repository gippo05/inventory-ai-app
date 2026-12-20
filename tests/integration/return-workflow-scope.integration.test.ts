import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  DrizzleInventoryRepositoryFactory,
  InventoryReturnWriterError,
  RESTOCK_RETURNED_OPERATION_MARKER,
  TransactionBoundInventoryReturnWriterFactory,
  type InventoryRepositoryFactory,
  type InventoryReturnWriterFactory,
} from "../../src/modules/inventory";
import {
  CreateReturn,
  DrizzleReturnRepositoryFactory,
  INSPECT_RETURN_OPERATION_NAMESPACE,
  InspectReturn,
  ReceiveReturn,
  ReturnWorkflowError,
  SalesRepositoryError,
  type InspectReturnCommand,
  type ReturnRepositoryFactory,
} from "../../src/modules/sales";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import { withTransactionContext } from "../../src/shared/infrastructure/database/transaction-manager";
import {
  TransactionCommitError,
  type TransactionContext,
  type TransactionManager,
} from "../../src/shared/primitives/transaction";
import { ReturnsFixture, type ReturnTenant, type TestRole } from "./fixtures/returns-fixture";

interface MarkerSnapshot {
  readonly sales: string;
  readonly inventory: string;
  readonly xactId: string;
}

interface MarkerProbe extends MarkerSnapshot {
  readonly phase: string;
}

async function readMarkers(tx: TransactionContext): Promise<MarkerSnapshot> {
  const rows = await tx.query(
    "select coalesce(current_setting('request.sales_internal_operation', true), '') as sales, coalesce(current_setting('request.inventory_internal_operation', true), '') as inventory, pg_current_xact_id()::text as xact_id",
  );
  const row = rows[0] ?? {};
  return {
    sales: String(row.sales ?? ""),
    inventory: String(row.inventory ?? ""),
    xactId: String(row.xact_id ?? ""),
  };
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

function inspectInput(
  target: { readonly returnId: string; readonly returnItemId: string },
  overrides: Partial<InspectReturnCommand> = {},
): InspectReturnCommand {
  return {
    returnId: target.returnId,
    returnItemId: target.returnItemId,
    sellableQuantity: BigInt(1),
    unsellableQuantity: BigInt(0),
    idempotencyKey: randomUUID(),
    ...overrides,
  };
}

function createProbingReturnRepositoryFactory(probes: MarkerProbe[]): ReturnRepositoryFactory {
  const inner = new DrizzleReturnRepositoryFactory();
  return {
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      const inspectReturnItem = repo.inspectReturnItem.bind(repo);
      const appendOutboxEvent = repo.appendOutboxEvent.bind(repo);
      repo.inspectReturnItem = async (...args) => {
        probes.push({ phase: "inspectReturnItem", ...(await readMarkers(context)) });
        return inspectReturnItem(...args);
      };
      repo.appendOutboxEvent = async (...args) => {
        probes.push({ phase: "appendOutboxEvent", ...(await readMarkers(context)) });
        return appendOutboxEvent(...args);
      };
      return repo;
    },
  };
}

function createProbingInventoryRepositoryFactory(probes: MarkerProbe[]): InventoryRepositoryFactory {
  const inner = new DrizzleInventoryRepositoryFactory();
  return {
    forTransaction(context) {
      const repo = inner.forTransaction(context);
      const appendStockMovement = repo.appendStockMovement.bind(repo);
      repo.appendStockMovement = async (input) => {
        probes.push({ phase: "appendStockMovement", ...(await readMarkers(context)) });
        return appendStockMovement(input);
      };
      return repo;
    },
  };
}

const baseReturnRepos = new DrizzleReturnRepositoryFactory();
const baseWriters = new TransactionBoundInventoryReturnWriterFactory(new DrizzleInventoryRepositoryFactory());

function buildWorkflowCommands(
  tenant: ReturnTenant,
  options: {
    readonly role?: TestRole;
    readonly transactions?: TransactionManager;
    readonly returnRepos?: ReturnRepositoryFactory;
    readonly writers?: InventoryReturnWriterFactory;
  } = {},
) {
  const contexts = { getExecutionContext: () => Promise.resolve(tenant.context(options.role ?? "MANAGER")) };
  const deps = [
    contexts,
    options.transactions ?? tenant.transactions,
    options.returnRepos ?? baseReturnRepos,
    options.writers ?? baseWriters,
  ] as const;
  return {
    create: new CreateReturn(...deps),
    receive: new ReceiveReturn(...deps),
    inspect: new InspectReturn(...deps),
  };
}

async function prepareReceivedReturn(tenant: ReturnTenant, quantity = BigInt(1), bundle = false) {
  const sale = await tenant.sold(quantity, bundle);
  const created = await buildWorkflowCommands(tenant, { role: "CASHIER" }).create.execute({
    orderId: sale.orderId,
    items: [{ orderItemId: sale.orderItemId, quantity }],
    reason: "Nested scope test return",
    idempotencyKey: randomUUID(),
  });
  const returnItemId = created.items[0]!.returnItemId;
  await buildWorkflowCommands(tenant, { role: "CASHIER" }).receive.execute({
    returnId: created.returnId,
    returnItemId,
    idempotencyKey: randomUUID(),
  });
  return { ...sale, returnId: created.returnId, returnItemId };
}

async function inspectInsideAmbientScopes(
  fixture: ReturnsFixture,
  tenant: ReturnTenant,
  target: { readonly returnId: string; readonly returnItemId: string },
  rollbackOuter = false,
): Promise<{ readonly caught: Error | undefined; readonly markers: MarkerSnapshot }> {
  let observed: { readonly caught: Error | undefined; readonly markers: MarkerSnapshot } | undefined;
  const outerError = await captureRejection(() =>
    fixture.runtime.sql.begin(async (client) => {
      await client.unsafe("set local role inventory_app");
      await client.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [tenant.actors.MANAGER]);
      observed = await withTransactionContext(client, fixture.runtime.sql.options, (rootTx) =>
        rootTx.withOperationScope("sales.create-return", (salesAmbientTx) =>
          salesAmbientTx.withOperationScope("inventory.adjust-stock", async (ambientTx) => {
            const bound: TransactionManager = {
              withinTransaction: (fn) => fn(ambientTx),
              withinActorTransaction: (_actor, fn) => fn(ambientTx),
            };
            const caught = await captureRejection(() =>
              buildWorkflowCommands(tenant, { transactions: bound }).inspect.execute(inspectInput(target)),
            );
            return { caught, markers: await readMarkers(ambientTx) };
          }),
        ),
      );
      if (rollbackOuter) throw new Error("Rollback outer transaction after observing restored markers");
    }),
  );
  if (!rollbackOuter && outerError) throw outerError;
  if (!observed) throw new Error("Expected ambient scope observation");
  return observed;
}

async function runNestedInspectionAndReplay(tenant: ReturnTenant) {
  const received = await prepareReceivedReturn(tenant, BigInt(1), true);
  const probes: MarkerProbe[] = [];
  const inspectKey = `nested-bundle-${randomUUID()}`;
  const service = buildWorkflowCommands(tenant, {
    returnRepos: createProbingReturnRepositoryFactory(probes),
    writers: new TransactionBoundInventoryReturnWriterFactory(createProbingInventoryRepositoryFactory(probes)),
  }).inspect;
  const first = await service.execute(inspectInput(received, { idempotencyKey: inspectKey }));
  const pooled = await tenant.transactions.withinActorTransaction(tenant.actors.MANAGER, (tx) => readMarkers(tx));
  const countsAfterFirst = await tenant.counts();
  const replay = await service.execute(inspectInput(received, { idempotencyKey: inspectKey }));
  const countsAfterReplay = await tenant.counts();
  const conflictCaught = await captureRejection(() => service.execute(inspectInput(received, {
    sellableQuantity: BigInt(0),
    unsellableQuantity: BigInt(1),
    idempotencyKey: inspectKey,
  })));
  return { first, probes, pooled, countsAfterFirst, replay, countsAfterReplay, conflictCaught };
}

async function runAmbientScopeScenarios(fixture: ReturnsFixture, tenant: ReturnTenant) {
  const okReturn = await prepareReceivedReturn(tenant, BigInt(1), false);
  const okOutcome = await inspectInsideAmbientScopes(fixture, tenant, okReturn);
  const overflowReturn = await prepareReceivedReturn(tenant, BigInt(1), false);
  await fixture.admin.sql`
    update public.inventory_positions
       set on_hand_quantity = 9223372036854775807
     where business_id = ${tenant.businessId}::uuid
       and location_id = ${tenant.locationId}::uuid
       and product_id = ${tenant.productA}::uuid
  `;
  const failureOutcome = await inspectInsideAmbientScopes(fixture, tenant, overflowReturn, true);
  return { okOutcome, failureOutcome };
}

describe("Return workflow & RestockReturned Phase 2A nested scope PG17 integration", () => {
  const fixture = new ReturnsFixture();
  let tenant: ReturnTenant;

  beforeAll(() => fixture.start());
  beforeEach(async () => { tenant = await fixture.tenant(); });
  afterAll(() => fixture.close());

  it("nests InspectReturn -> RestockReturned inside one PG transaction with exact marker transitions, single xact id, replay, and zero pooled leak", async () => {
    const run = await runNestedInspectionAndReplay(tenant);
    expect(run.first.state).toBe("INSPECTED");
    expect(run.probes.map((p) => [p.phase, p.sales, p.inventory])).toEqual([
      ["inspectReturnItem", INSPECT_RETURN_OPERATION_NAMESPACE, ""],
      ["appendStockMovement", INSPECT_RETURN_OPERATION_NAMESPACE, RESTOCK_RETURNED_OPERATION_MARKER],
      ["appendStockMovement", INSPECT_RETURN_OPERATION_NAMESPACE, RESTOCK_RETURNED_OPERATION_MARKER],
      ["appendOutboxEvent", INSPECT_RETURN_OPERATION_NAMESPACE, ""],
    ]);
    expect(new Set(run.probes.map((p) => p.xactId)).size).toBe(1);
    expect([run.pooled.sales, run.pooled.inventory]).toEqual(["", ""]);
    expect(run.replay).toEqual(run.first);
    expect(run.countsAfterReplay).toEqual(run.countsAfterFirst);
    const conflictErr = assertWorkflowFailure(run.conflictCaught, "IDEMPOTENCY_CONFLICT");
    expect(describeSalesRepoCause(conflictErr)).toEqual({ isSalesRepo: true, isCommit: false, sqlState: null });
  });

  it("restores ambient Sales and Inventory scopes across nested InspectReturn on both commit and non-DB domain failure", async () => {
    const { okOutcome, failureOutcome } = await runAmbientScopeScenarios(fixture, tenant);
    expect(okOutcome.caught).toBeUndefined();
    const typedOverflow = assertWorkflowFailure(failureOutcome.caught, "INVALID_STATE");
    expect(typedOverflow.cause).toBeInstanceOf(InventoryReturnWriterError);
    expect(typedOverflow.cause).not.toBeInstanceOf(TransactionCommitError);
    expect([okOutcome.markers, failureOutcome.markers].map((m) => [m.sales, m.inventory])).toEqual([
      ["sales.create-return", "inventory.adjust-stock"],
      ["sales.create-return", "inventory.adjust-stock"],
    ]);
  });
});
