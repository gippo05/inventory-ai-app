import postgres from "postgres";
import { describe, expect, it } from "vitest";

import { asProductId } from "../../src/modules/catalog";
import { InventoryRepositoryError, InventoryReturnWriterError, RESTOCK_RETURNED_OPERATION_MARKER, TransactionBoundInventoryReturnWriterFactory, asInventoryPositionId, asStockMovementId, type InventoryRepository, type InventoryRepositoryFactory } from "../../src/modules/inventory";
import { INSPECT_RETURN_OPERATION_NAMESPACE, InspectReturn, ReturnWorkflowError, SalesRepositoryError, asOrderId, type ReturnItemRecord, type ReturnRepository, type SalesRepositoryErrorCode } from "../../src/modules/sales";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import { TransactionCommitError, TransactionScopeError, type TransactionCommitErrorReason, type TransactionContext, type TransactionManager, type TransactionOperation, type TransactionScopeErrorCode } from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000101");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000102");
const locationId = asLocationId("00000000-0000-4000-8000-000000000103");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000104");
const orderId = asOrderId("00000000-0000-4000-8000-000000000105");
const orderItemId = "00000000-0000-4000-8000-000000000106";
const returnId = "00000000-0000-4000-8000-000000000107";
const returnItemId = "00000000-0000-4000-8000-000000000108";
const productA = asProductId("00000000-0000-4000-8000-000000000110");
const productB = asProductId("00000000-0000-4000-8000-000000000111");
const bundleId = "00000000-0000-4000-8000-000000000112";
const positionId = asInventoryPositionId("00000000-0000-4000-8000-000000000113");
const movementId = asStockMovementId("00000000-0000-4000-8000-000000000114");
const managerContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "MANAGER" };
const unused = () => Promise.reject(new Error("Unused"));

function makePgError(code: string, message: string): postgres.PostgresError {
  return Object.assign(new postgres.PostgresError(message), { code });
}

async function captureError<T>(work: () => Promise<T>): Promise<Error | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function expectWriterError(caught: Error | undefined): InventoryReturnWriterError {
  expect(caught).toBeInstanceOf(InventoryReturnWriterError);
  if (!(caught instanceof InventoryReturnWriterError)) throw new TypeError("Expected InventoryReturnWriterError");
  return caught;
}

function expectWriterCause(failure: ReturnWorkflowError): InventoryReturnWriterError {
  expect(failure.cause).toBeInstanceOf(InventoryReturnWriterError);
  expect(failure.cause).not.toBeInstanceOf(TransactionCommitError);
  if (!(failure.cause instanceof InventoryReturnWriterError)) throw new TypeError("Expected InventoryReturnWriterError cause");
  return failure.cause;
}

function expectCommitCause(failure: ReturnWorkflowError): TransactionCommitError {
  expect(failure.cause).toBeInstanceOf(TransactionCommitError);
  if (!(failure.cause instanceof TransactionCommitError)) throw new TypeError("Expected TransactionCommitError cause");
  return failure.cause;
}

const receivedItem: ReturnItemRecord = {
  id: returnItemId, businessId, locationId, returnId, orderId, orderItemId, quantity: BigInt(3), state: "RECEIVED",
  targetType: "BUNDLE", targetId: bundleId,
  historicalComponents: [{ productId: productB, requiredQuantity: "1" }, { productId: productA, requiredQuantity: "2" }],
  historicalBundleSource: "ORDER_ITEM_SNAPSHOT", receivedBy: actorId, receivedAt: new Date("2026-09-05T14:00:00.000Z"),
  sellableQuantity: null, unsellableQuantity: null, inspectedBy: null, inspectedAt: null, inspectionNote: null,
};

const fulfilledOrder = {
  id: orderId, businessId, locationId, channel: "PHYSICAL_STORE" as const, paymentTerms: "PAY_NOW" as const,
  fulfillmentStatus: "FULFILLED" as const, totalAmount: Money.fromMinorUnits(BigInt(3000), "PHP"),
  createdBy: actorId, createdAt: new Date("2026-09-05T12:00:00.000Z"), fulfilledAt: new Date("2026-09-05T12:00:00.000Z"),
};

interface FaultConfig {
  readonly claimError?: Error;
  readonly errorOnMovement?: Error;
  readonly commitError?: Error;
  readonly scopeErrorOnOperation?: Partial<Record<TransactionOperation, Error>>;
}

function buildInspectService(config: FaultConfig): InspectReturn {
  function makeTxContext(): TransactionContext {
    return {
      kind: "transaction", driver: {}, query: () => Promise.resolve([]),
      withOperationScope: (operation, work) => {
        const injected = config.scopeErrorOnOperation?.[operation];
        return injected ? Promise.reject(injected) : work(makeTxContext());
      },
    };
  }
  const runTx = async <T>(work: (context: TransactionContext) => Promise<T>) => {
    const res = await work(makeTxContext());
    if (config.commitError) throw config.commitError;
    return res;
  };
  const transactions: TransactionManager = { withinTransaction: runTx, withinActorTransaction: (_actor, work) => runTx(work) };
  const returnRepo: ReturnRepository = {
    claimIdempotency: (input) => (config.claimError ? Promise.reject(config.claimError) : Promise.resolve({ kind: "CLAIMED", recordId: input.idempotencyKey })),
    completeIdempotency: () => Promise.resolve(), appendOutboxEvent: () => Promise.resolve(),
    lockOrderForWholesale: () => Promise.resolve(fulfilledOrder),
    findReturnItem: () => Promise.resolve(receivedItem), lockReturnItem: () => Promise.resolve(receivedItem),
    inspectReturnItem: () => Promise.resolve(),
    createOrder: unused, createOrderItems: unused, createPayments: unused, markWholesaleFulfilled: unused, markWholesaleCancelled: unused,
    listOrderPayments: unused, listReturnSourceItems: unused, createReturn: unused, receiveReturnItem: unused, validateReturnLink: unused,
    createRefundRequest: unused, findRefundRequest: unused, lockRefundRequest: unused, listRefundAmounts: unused, decideRefundRequest: unused, createRefund: unused,
  };
  const inventoryRepo: InventoryRepository = {
    claimIdempotency: unused, completeIdempotency: unused, appendOutboxEvent: unused,
    lockOrCreatePosition: (state) => Promise.resolve({ id: positionId, state: { ...state, onHandQuantity: BigInt(10), reservedQuantity: BigInt(2) } }),
    savePosition: () => Promise.resolve(),
    appendStockMovement: () => (config.errorOnMovement ? Promise.reject(config.errorOnMovement) : Promise.resolve(movementId)),
  };
  return new InspectReturn(
    { getExecutionContext: () => Promise.resolve(managerContext) },
    transactions,
    { forTransaction: () => returnRepo },
    new TransactionBoundInventoryReturnWriterFactory({ forTransaction: () => inventoryRepo }),
    { now: () => new Date("2026-09-06T12:00:00.000Z") },
  );
}

async function runFailingInspect(idempotencyKey: string, config: FaultConfig): Promise<ReturnWorkflowError> {
  const caught = await captureError(() =>
    buildInspectService(config).execute({ returnId, returnItemId, sellableQuantity: BigInt(1), unsellableQuantity: BigInt(2), idempotencyKey }),
  );
  expect(caught).toBeInstanceOf(ReturnWorkflowError);
  if (!(caught instanceof ReturnWorkflowError)) throw new TypeError("Expected ReturnWorkflowError");
  return caught;
}

function contextFailingScopeSetup(failure: Error): TransactionContext {
  return { kind: "transaction", driver: {}, query: () => Promise.resolve([]), withOperationScope: () => Promise.reject(failure) };
}

function mapFaultScenarios<TInput, TResult>(
  items: readonly TInput[],
  buildCase: (item: TInput) => { readonly key: string; readonly config: FaultConfig; readonly project: (failure: ReturnWorkflowError) => TResult },
): Promise<readonly TResult[]> {
  return Promise.all(items.map(async (item) => {
    const spec = buildCase(item);
    return spec.project(await runFailingInspect(spec.key, spec.config));
  }));
}

async function runDirectSetupFaults() {
  const unusedRepoFactory: InventoryRepositoryFactory = {
    forTransaction: () => { throw new Error("Repository should not be bound when scope setup fails"); },
  };
  const directFactory = new TransactionBoundInventoryReturnWriterFactory(unusedRepoFactory);
  const abortedPgErr = makePgError("25P02", "transaction already aborted");
  const plainErr = new Error("non-pg setup failure");
  const lookAlikeErr = Object.assign(new Error("app-lookalike"), { name: "PostgresError", severity: "ERROR", code: "23505" });
  const baseCommand = {
    executionContext: managerContext, returnId, returnItemId, orderId, orderItemId,
    demands: [{ productId: productA, quantity: BigInt(1) }], historicalBundleSource: null,
    operationNamespace: INSPECT_RETURN_OPERATION_NAMESPACE, idempotencyKey: "direct-setup-fault",
  } as const;
  const invoke = (failure: Error, empty = false) =>
    captureError(() => directFactory.forTransaction(contextFailingScopeSetup(failure)).restockReturned(empty ? { ...baseCommand, demands: [] } : baseCommand));
  const [pgCaught, plainCaught, lookAlikeCaught, businessCaught] = await Promise.all([
    invoke(abortedPgErr), invoke(plainErr), invoke(lookAlikeErr), invoke(abortedPgErr, true),
  ]);
  return {
    abortedPgErr, plainErr, lookAlikeErr,
    pgWriter: expectWriterError(pgCaught),
    plainWriter: expectWriterError(plainCaught),
    lookAlikeWriter: expectWriterError(lookAlikeCaught),
    businessWriter: expectWriterError(businessCaught),
  };
}

describe("Return workflow & RestockReturned error and cause mapping", () => {
  it("preserves pre-commit repository and nested restock error causes distinctly from TransactionCommitError", async () => {
    const salesCases: readonly SalesRepositoryErrorCode[] = ["IDEMPOTENCY_CONFLICT", "NOT_AUTHORIZED", "INVALID_STATE", "PERSISTENCE_FAILED"];
    const salesRuns = await mapFaultScenarios(salesCases, (code) => {
      const repoErr = new SalesRepositoryError(code, true, { cause: makePgError("42501", `sales ${code}`) });
      return { key: `sales-${code}`, config: { claimError: repoErr }, project: (f) => [f.code, f.cause === repoErr, f.cause instanceof TransactionCommitError] as const };
    });
    expect(salesRuns).toEqual(salesCases.map((code) => [code, true, false]));

    const nestedCases: readonly (readonly [InventoryRepositoryError["code"], string])[] = [
      ["NOT_AUTHORIZED", "42501"], ["INVALID_STATE", "23514"], ["PERSISTENCE_FAILED", "23505"],
    ];
    const nestedRuns = await mapFaultScenarios(nestedCases, ([invCode, sqlState]) => {
      const invErr = new InventoryRepositoryError(invCode, true, { cause: makePgError(sqlState, `nested ${sqlState}`) });
      return {
        key: `nested-${sqlState}`, config: { errorOnMovement: invErr },
        project: (f) => { const w = expectWriterCause(f); return [f.code, w.transactionAborted, w.cause === invErr, postgresErrorCode(f)] as const; },
      };
    });
    expect(nestedRuns).toEqual([["NOT_AUTHORIZED", true, true, "42501"], ["INVALID_STATE", true, true, "23514"], ["PERSISTENCE_FAILED", true, true, "23505"]]);
  });

  it("maps TransactionScopeError from nested restock scopes to PERSISTENCE_FAILED without losing cause", async () => {
    const scopeCodes: readonly TransactionScopeErrorCode[] = ["INVALID_OPERATION", "OVERLAPPING_SCOPE", "STALE_HANDLE", "CLEANUP_FAILED"];
    const runs = await mapFaultScenarios(scopeCodes, (code) => {
      const err = new TransactionScopeError(code, `nested ${code}`);
      return {
        key: `nested-scope-${code}`, config: { scopeErrorOnOperation: { [RESTOCK_RETURNED_OPERATION_MARKER]: err } },
        project: (f) => [f.code, f.cause === err, f.cause instanceof TransactionCommitError] as const,
      };
    });
    expect(runs).toEqual(scopeCodes.map(() => ["PERSISTENCE_FAILED", true, false]));
  });

});

describe("Return workflow TransactionCommitError mapping", () => {
  it("maps TransactionCommitError reasons cleanly and distinguishes commit-phase failures from statement causes", async () => {
    const commitCases: readonly (readonly [TransactionCommitErrorReason, string])[] = [
      ["NOT_AUTHORIZED", "42501"], ["INVALID_STATE", "23514"], ["CONFLICT", "23505"], ["CONFLICT", "40001"], ["PERSISTENCE_FAILED", "53300"],
    ];
    const observed = await mapFaultScenarios(commitCases, ([reason, sqlState]) => {
      const commitErr = new TransactionCommitError(reason, "Transaction commit failed", { code: sqlState, cause: makePgError(sqlState, `commit ${sqlState}`) });
      return {
        key: `commit-${reason}-${sqlState}`, config: { commitError: commitErr },
        project: (f) => { const c = expectCommitCause(f); return [f.code, c === commitErr, c.phase, c.reason, c.code, postgresErrorCode(f)] as const; },
      };
    });
    expect(observed).toEqual([
      ["NOT_AUTHORIZED", true, "commit", "NOT_AUTHORIZED", "42501", "42501"],
      ["INVALID_STATE", true, "commit", "INVALID_STATE", "23514", "23514"],
      ["PERSISTENCE_FAILED", true, "commit", "CONFLICT", "23505", "23505"],
      ["PERSISTENCE_FAILED", true, "commit", "CONFLICT", "40001", "40001"],
      ["PERSISTENCE_FAILED", true, "commit", "PERSISTENCE_FAILED", "53300", "53300"],
    ]);
  });
});

describe("RestockReturned nested scope setup fault parity", () => {
  it("preserves original PostgresError cause and transactionAborted parity on nested Inventory scope setup faults without misclassifying business or look-alike errors", async () => {
    const setupPgErr = makePgError("57014", "nested scope setup cancelled");
    const workflowErr = await runFailingInspect("nested-setup-pg-57014", { scopeErrorOnOperation: { [RESTOCK_RETURNED_OPERATION_MARKER]: setupPgErr } });
    const writerFromWorkflow = expectWriterCause(workflowErr);
    expect([workflowErr.code, writerFromWorkflow.code, writerFromWorkflow.transactionAborted, writerFromWorkflow.cause === setupPgErr, postgresErrorCode(workflowErr)]).toEqual([
      "PERSISTENCE_FAILED", "PERSISTENCE_FAILED", true, true, "57014",
    ]);
    const direct = await runDirectSetupFaults();
    expect([direct.pgWriter.code, direct.pgWriter.transactionAborted, direct.pgWriter.cause === direct.abortedPgErr]).toEqual(["PERSISTENCE_FAILED", true, true]);
    expect([direct.plainWriter.code, direct.plainWriter.transactionAborted, direct.plainWriter.cause === direct.plainErr]).toEqual(["PERSISTENCE_FAILED", false, true]);
    expect([direct.lookAlikeWriter.code, direct.lookAlikeWriter.transactionAborted, direct.lookAlikeWriter.cause === direct.lookAlikeErr]).toEqual(["PERSISTENCE_FAILED", false, true]);
    expect([direct.businessWriter.code, direct.businessWriter.transactionAborted]).toEqual(["VALIDATION_FAILED", false]);
  });
});
