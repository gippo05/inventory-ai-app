import postgres from "postgres";
import { describe, expect, it } from "vitest";

import { asProductId, type CatalogCommerceProductTarget, type CatalogCommerceReaderFactory } from "../../src/modules/catalog";
import {
  FULFILL_AVAILABLE_OPERATION_MARKER, InventoryCommerceWriterError, InventoryRepositoryError,
  TransactionBoundInventoryCommerceWriterFactory, asInventoryPositionId, asStockMovementId,
  type InventoryCommerceWriterErrorCode, type InventoryCommerceWriterFactory, type InventoryRepository, type InventoryRepositoryFactory,
} from "../../src/modules/inventory";
import {
  COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, CompletePhysicalSale, CompletePhysicalSaleError, SalesRepositoryError,
  type CompletePhysicalSaleCommand, type CompletePhysicalSaleErrorCode, type SalesRepository, type SalesRepositoryErrorCode,
} from "../../src/modules/sales";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import {
  TransactionCommitError, TransactionScopeError, type TransactionCommitErrorReason,
  type TransactionContext, type TransactionManager, type TransactionOperation, type TransactionScopeErrorCode,
} from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000301");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000302");
const locationId = asLocationId("00000000-0000-4000-8000-000000000303");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000304");
const productA = asProductId("00000000-0000-4000-8000-000000000310");
const positionId = asInventoryPositionId("00000000-0000-4000-8000-000000000311");
const movementId = asStockMovementId("00000000-0000-4000-8000-000000000312");
const cashierContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "CASHIER" };
const php = (minor: number) => Money.fromMinorUnits(BigInt(minor), "PHP");
const unused = () => Promise.reject(new Error("Unused"));

const catalogProduct: CatalogCommerceProductTarget = {
  targetType: "PRODUCT", productId: productA, businessId, sku: "SKU-ERR-A", name: "Error Product",
  currentRetailPrice: php(500), currentTechnicianPrice: php(400), currentCost: php(200),
};

interface FaultConfig {
  readonly commitError?: Error;
  readonly scopeErrorOnOperation?: Partial<Record<TransactionOperation, Error>>;
  readonly errorOnCreateOrder?: Error;
  readonly errorOnMovement?: Error;
  readonly writerError?: Error;
}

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

function expectSaleError(caught: Error | undefined): CompletePhysicalSaleError {
  expect(caught).toBeInstanceOf(CompletePhysicalSaleError);
  if (!(caught instanceof CompletePhysicalSaleError)) throw new TypeError("Expected CompletePhysicalSaleError");
  return caught;
}

function expectWriterError(caught: Error | undefined): InventoryCommerceWriterError {
  expect(caught).toBeInstanceOf(InventoryCommerceWriterError);
  if (!(caught instanceof InventoryCommerceWriterError)) throw new TypeError("Expected InventoryCommerceWriterError");
  return caught;
}

function expectWriterCause(failure: CompletePhysicalSaleError): InventoryCommerceWriterError {
  expect(failure.cause).toBeInstanceOf(InventoryCommerceWriterError);
  expect(failure.cause).not.toBeInstanceOf(TransactionCommitError);
  if (!(failure.cause instanceof InventoryCommerceWriterError)) throw new TypeError("Expected InventoryCommerceWriterError cause");
  return failure.cause;
}

function expectCommitCause(failure: CompletePhysicalSaleError): TransactionCommitError {
  expect(failure.cause).toBeInstanceOf(TransactionCommitError);
  if (!(failure.cause instanceof TransactionCommitError)) throw new TypeError("Expected TransactionCommitError cause");
  return failure.cause;
}

function createFaultTransactionManager(config: FaultConfig): TransactionManager {
  function makeContext(): TransactionContext {
    return {
      kind: "transaction",
      driver: {},
      query: () => Promise.resolve([]),
      withOperationScope<T>(operation: TransactionOperation, work: (scoped: TransactionContext) => Promise<T>): Promise<T> {
        const injected = config.scopeErrorOnOperation?.[operation];
        if (injected) return Promise.reject(injected);
        return work(makeContext());
      },
    };
  }
  return {
    withinTransaction: unused,
    async withinActorTransaction<T>(_actor: typeof actorId, work: (tx: TransactionContext) => Promise<T>): Promise<T> {
      const value = await work(makeContext());
      if (config.commitError) throw config.commitError;
      return value;
    },
  };
}

function createFaultSalesRepository(config: FaultConfig): SalesRepository {
  return {
    claimIdempotency: () => Promise.resolve({ kind: "CLAIMED", recordId: "00000000-0000-4000-8000-000000000320" }),
    completeIdempotency: () => Promise.resolve(),
    createOrder: () => (config.errorOnCreateOrder ? Promise.reject(config.errorOnCreateOrder) : Promise.resolve()),
    createOrderItems: () => Promise.resolve(),
    createPayments: () => Promise.resolve(),
    appendOutboxEvent: () => Promise.resolve(),
    lockOrderForWholesale: unused,
    listOrderPayments: unused,
    markWholesaleFulfilled: unused,
    markWholesaleCancelled: unused,
  };
}

function createFaultInventoryRepository(config: FaultConfig): InventoryRepository {
  return {
    claimIdempotency: unused,
    completeIdempotency: unused,
    appendOutboxEvent: unused,
    lockOrCreatePosition: (state) => Promise.resolve({ id: positionId, state: { ...state, onHandQuantity: BigInt(10), reservedQuantity: BigInt(0) } }),
    savePosition: () => Promise.resolve(),
    appendStockMovement: () => (config.errorOnMovement ? Promise.reject(config.errorOnMovement) : Promise.resolve(movementId)),
  };
}

function saleCommand(idempotencyKey: string): CompletePhysicalSaleCommand {
  return {
    idempotencyKey,
    lines: [{ targetType: "PRODUCT", targetId: productA, quantity: BigInt(2), selectedPriceTier: "RETAIL", expectedBaseUnitPrice: php(500) }],
    payments: [{ method: "CASH", amount: php(1000), externalReference: null }],
  };
}

async function runFailingSale(idempotencyKey: string, config: FaultConfig): Promise<CompletePhysicalSaleError> {
  const catalogFactory: CatalogCommerceReaderFactory = {
    forTransaction: () => ({
      resolveProduct: () => Promise.resolve(catalogProduct),
      resolveBundle: () => Promise.resolve(null),
      resolvePrice: unused,
    }),
  };
  const invFactory: InventoryRepositoryFactory = { forTransaction: () => createFaultInventoryRepository(config) };
  const baseWriter = new TransactionBoundInventoryCommerceWriterFactory(invFactory);
  const writerFactory: InventoryCommerceWriterFactory = config.writerError
    ? { forTransaction: () => ({ fulfillAvailable: () => Promise.reject(config.writerError) }) }
    : baseWriter;
  const command = new CompletePhysicalSale(
    { getExecutionContext: () => Promise.resolve(cashierContext) },
    createFaultTransactionManager(config),
    { forTransaction: () => createFaultSalesRepository(config) },
    catalogFactory,
    writerFactory,
  );
  return expectSaleError(await captureError(() => command.execute(saleCommand(idempotencyKey))));
}

function mapFaultScenarios<I, O>(
  items: readonly I[],
  build: (item: I) => { readonly key: string; readonly config: FaultConfig; readonly project: (failure: CompletePhysicalSaleError) => O },
): Promise<O[]> {
  return Promise.all(items.map(async (item) => {
    const spec = build(item);
    return spec.project(await runFailingSale(spec.key, spec.config));
  }));
}

async function runDirectSetupFaults() {
  const noopFactory: InventoryRepositoryFactory = { forTransaction: () => createFaultInventoryRepository({}) };
  const writerFactory = new TransactionBoundInventoryCommerceWriterFactory(noopFactory);
  const runWith = async (scopeFault: Error, quantity = BigInt(1)) => {
    const tx: TransactionContext = {
      kind: "transaction", driver: {}, query: () => Promise.resolve([]),
      withOperationScope: () => Promise.reject(scopeFault),
    };
    return expectWriterError(await captureError(() => writerFactory.forTransaction(tx).fulfillAvailable({
      executionContext: cashierContext, demands: [{ productId: productA, quantity }],
      operationNamespace: COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE, idempotencyKey: "direct-fault",
    })));
  };
  const abortedPgErr = makePgError("57014", "statement timeout");
  const plainErr = new Error("transport disconnected");
  const lookAlikeErr = Object.assign(new Error("fake pg error"), { code: "57014" });
  return {
    abortedPgErr, plainErr, lookAlikeErr,
    pgWriter: await runWith(abortedPgErr),
    plainWriter: await runWith(plainErr),
    lookAlikeWriter: await runWith(lookAlikeErr),
    businessWriter: await runWith(plainErr, BigInt(0)),
  };
}

describe("CompletePhysicalSale repository & writer error mapping", () => {
  it("preserves SalesRepositoryError, InventoryRepositoryError, and InventoryCommerceWriterError causes and transactionAborted parity", async () => {
    const salesCases: readonly SalesRepositoryErrorCode[] = ["IDEMPOTENCY_CONFLICT", "NOT_AUTHORIZED", "INVALID_STATE", "PERSISTENCE_FAILED"];
    const salesRuns = await mapFaultScenarios(salesCases, (code) => {
      const repoErr = new SalesRepositoryError(code, true, { cause: makePgError("42501", code) });
      return { key: `sales-${code}`, config: { errorOnCreateOrder: repoErr }, project: (f) => [f.code, f.cause === repoErr, f.cause instanceof TransactionCommitError] as const };
    });
    expect(salesRuns).toEqual(salesCases.map((code) => [code, true, false]));

    const nestedCases: readonly (readonly [InventoryRepositoryError["code"], string, CompletePhysicalSaleErrorCode])[] = [
      ["NOT_AUTHORIZED", "42501", "NOT_AUTHORIZED"], ["INVALID_STATE", "23514", "PERSISTENCE_FAILED"],
      ["PERSISTENCE_FAILED", "23505", "PERSISTENCE_FAILED"], ["IDEMPOTENCY_CONFLICT", "23505", "PERSISTENCE_FAILED"],
    ];
    const nestedRuns = await mapFaultScenarios(nestedCases, ([invCode, sqlState]) => {
      const invErr = new InventoryRepositoryError(invCode, true, { cause: makePgError(sqlState, `nested-${invCode}`) });
      return {
        key: `inv-${invCode}`, config: { errorOnMovement: invErr },
        project: (f) => { const w = expectWriterCause(f); return [f.code, w.transactionAborted, w.cause === invErr, postgresErrorCode(f)] as const; },
      };
    });
    expect(nestedRuns).toEqual(nestedCases.map(([, sqlState, expected]) => [expected, true, true, sqlState]));

    const writerCases: readonly (readonly [InventoryCommerceWriterErrorCode, CompletePhysicalSaleErrorCode])[] = [
      ["NOT_AUTHORIZED", "NOT_AUTHORIZED"], ["INSUFFICIENT_AVAILABLE", "INSUFFICIENT_AVAILABLE"],
      ["VALIDATION_FAILED", "INVALID_STATE"], ["INVALID_STATE", "PERSISTENCE_FAILED"], ["PERSISTENCE_FAILED", "PERSISTENCE_FAILED"],
    ];
    const writerRuns = await mapFaultScenarios(writerCases, ([writerCode]) => {
      const writerErr = new InventoryCommerceWriterError(writerCode, false);
      return { key: `writer-${writerCode}`, config: { writerError: writerErr }, project: (f) => [f.code, f.cause === writerErr] as const };
    });
    expect(writerRuns).toEqual(writerCases.map(([, expected]) => [expected, true]));
  });
});

describe("CompletePhysicalSale TransactionScopeError & TransactionCommitError mapping", () => {
  it("maps TransactionScopeError from outer sales and nested inventory scopes to PERSISTENCE_FAILED without losing cause", async () => {
    const scopeCodes: readonly TransactionScopeErrorCode[] = ["INVALID_OPERATION", "OVERLAPPING_SCOPE", "STALE_HANDLE", "CLEANUP_FAILED"];
    const runScope = (operation: TransactionOperation) => mapFaultScenarios(scopeCodes, (code) => {
      const err = new TransactionScopeError(code, `${operation}-${code}`);
      return { key: `${operation}-${code}`, config: { scopeErrorOnOperation: { [operation]: err } }, project: (f) => [f.code, f.cause === err, f.cause instanceof TransactionCommitError] as const };
    });
    expect(await runScope(COMPLETE_PHYSICAL_SALE_OPERATION_NAMESPACE)).toEqual(scopeCodes.map(() => ["PERSISTENCE_FAILED", true, false]));
    expect(await runScope(FULFILL_AVAILABLE_OPERATION_MARKER)).toEqual(scopeCodes.map(() => ["PERSISTENCE_FAILED", true, false]));
  });

  it("maps TransactionCommitError reasons cleanly and distinguishes commit-phase failures from statement causes", async () => {
    const commitCases: readonly (readonly [TransactionCommitErrorReason, string])[] = [
      ["NOT_AUTHORIZED", "42501"], ["INVALID_STATE", "23514"], ["CONFLICT", "23505"], ["CONFLICT", "40001"], ["PERSISTENCE_FAILED", "53300"],
    ];
    const observed = await mapFaultScenarios(commitCases, ([reason, sqlState]) => {
      const commitErr = new TransactionCommitError(reason, "Transaction commit failed", { code: sqlState, cause: makePgError(sqlState, `commit-${sqlState}`) });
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

describe("FulfillAvailable nested scope setup fault parity", () => {
  it("preserves raw PostgresError cause and transactionAborted parity on nested FulfillAvailable setup faults", async () => {
    const setupPgErr = makePgError("57014", "nested scope setup cancelled");
    const saleErr = await runFailingSale("nested-setup-57014", { scopeErrorOnOperation: { [FULFILL_AVAILABLE_OPERATION_MARKER]: setupPgErr } });
    const writer = expectWriterCause(saleErr);
    expect([saleErr.code, writer.code, writer.transactionAborted, writer.cause === setupPgErr, postgresErrorCode(saleErr)]).toEqual([
      "PERSISTENCE_FAILED", "PERSISTENCE_FAILED", true, true, "57014",
    ]);
    const direct = await runDirectSetupFaults();
    expect([direct.pgWriter.code, direct.pgWriter.transactionAborted, direct.pgWriter.cause === direct.abortedPgErr]).toEqual(["PERSISTENCE_FAILED", true, true]);
    expect([direct.plainWriter.code, direct.plainWriter.transactionAborted, direct.plainWriter.cause === direct.plainErr]).toEqual(["PERSISTENCE_FAILED", false, true]);
    expect([direct.lookAlikeWriter.code, direct.lookAlikeWriter.transactionAborted, direct.lookAlikeWriter.cause === direct.lookAlikeErr]).toEqual(["PERSISTENCE_FAILED", false, true]);
    expect([direct.businessWriter.code, direct.businessWriter.transactionAborted]).toEqual(["VALIDATION_FAILED", false]);
  });
});
