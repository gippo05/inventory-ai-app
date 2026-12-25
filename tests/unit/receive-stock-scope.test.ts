import postgres from "postgres";
import { describe, expect, it } from "vitest";

import {
  CatalogRepositoryError,
  asProductId,
  type CatalogRepository,
  type CatalogRepositoryFactory,
  type ProductView,
} from "../../src/modules/catalog";
import {
  DrizzleInventoryRepository,
  InventoryRepositoryError,
  RECEIVE_STOCK_OPERATION_NAMESPACE,
  ReceiveStock,
  ReceiveStockError,
  asInventoryPositionId,
  asStockMovementId,
  type AppendOutboxEventInput,
  type IdempotencyClaim,
  type InventoryPositionRecord,
  type InventoryRepository,
  type InventoryRepositoryErrorCode,
  type ReceiveStockCommand,
  type ReceiveStockOutcome,
} from "../../src/modules/inventory";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import {
  TransactionCommitError,
  TransactionScopeError,
  type TransactionCommitErrorReason,
  type TransactionContext,
  type TransactionManager,
  type TransactionOperation,
  type TransactionScopeErrorCode,
} from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000011");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000012");
const locationId = asLocationId("00000000-0000-4000-8000-000000000013");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000014");
const productId = asProductId("00000000-0000-4000-8000-000000000015");
const positionId = asInventoryPositionId("00000000-0000-4000-8000-000000000016");
const movementId = asStockMovementId("00000000-0000-4000-8000-000000000017");

const managerContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "MANAGER" };

const activeProduct: ProductView = {
  id: productId,
  businessId,
  sku: "SCOPE-SKU-1",
  name: "Scoped Product",
  category: "General",
  status: "ACTIVE",
  currentCost: null,
  currentRetailPrice: null,
  currentTechnicianPrice: null,
  archivedAt: null,
  images: [],
};

function command(overrides: Partial<ReceiveStockCommand> = {}): ReceiveStockCommand {
  return { businessId, locationId, productId, quantity: BigInt(10), idempotencyKey: "scope-receive-1", ...overrides };
}

function canonicalFingerprint(outcome: ReceiveStockOutcome): string {
  return JSON.stringify({
    businessId: outcome.businessId,
    locationId: outcome.locationId,
    productId: outcome.productId,
    quantity: outcome.receivedQuantity,
    operationNamespace: outcome.operationNamespace,
  });
}

function createPgError(code: string, message: string): postgres.PostgresError {
  return Object.assign(new postgres.PostgresError(message), { code });
}

function unsupportedCatalogMethod(): Promise<never> {
  return Promise.reject(new Error("Unused CatalogRepository method in ReceiveStock scope test"));
}

class RecordingCatalogRepository implements CatalogRepository {
  getProductCalls = 0;
  constructor(private readonly product: ProductView | null, private readonly catalogError?: Error) {}

  createProduct = unsupportedCatalogMethod;
  lockProduct = unsupportedCatalogMethod;
  lockProductForCommerce = unsupportedCatalogMethod;
  updateProduct = unsupportedCatalogMethod;
  archiveProduct = unsupportedCatalogMethod;
  createBundle = unsupportedCatalogMethod;
  lockBundle = unsupportedCatalogMethod;
  lockBundleForCommerce = unsupportedCatalogMethod;
  updateBundle = unsupportedCatalogMethod;
  archiveBundle = unsupportedCatalogMethod;
  replaceBundleComponents = unsupportedCatalogMethod;
  listProducts = unsupportedCatalogMethod;
  listBundles = unsupportedCatalogMethod;
  getBundle = unsupportedCatalogMethod;
  listPriceHistory = unsupportedCatalogMethod;

  getProduct(): Promise<ProductView | null> {
    this.getProductCalls += 1;
    if (this.catalogError) return Promise.reject(this.catalogError);
    return Promise.resolve(this.product);
  }
}

class RecordingInventoryRepository implements InventoryRepository {
  position: InventoryPositionRecord = {
    id: positionId,
    state: { businessId, productId, locationId, onHandQuantity: BigInt(0), reservedQuantity: BigInt(0) },
  };
  committed: { fingerprint: string; outcome: ReceiveStockOutcome } | null = null;
  claimError: Error | null = null;
  outboxError: Error | null = null;
  lockCalls = 0;
  saveCalls = 0;
  movementCalls = 0;
  outboxCalls = 0;
  completeCalls = 0;

  claimIdempotency(input: { requestFingerprint: string }): Promise<IdempotencyClaim> {
    if (this.claimError) return Promise.reject(this.claimError);
    if (this.committed) {
      if (this.committed.fingerprint !== input.requestFingerprint) {
        return Promise.reject(new InventoryRepositoryError("IDEMPOTENCY_CONFLICT"));
      }
      return Promise.resolve({
        kind: "COMMITTED",
        record: { id: "idem-1", requestFingerprint: this.committed.fingerprint, outcome: this.committed.outcome },
      });
    }
    return Promise.resolve({ kind: "CLAIMED", recordId: "idem-1" });
  }

  completeIdempotency(_recordId: string, outcome: ReceiveStockOutcome): Promise<void> {
    this.completeCalls += 1;
    this.committed = { fingerprint: canonicalFingerprint(outcome), outcome };
    return Promise.resolve();
  }

  lockOrCreatePosition(): Promise<InventoryPositionRecord> {
    this.lockCalls += 1;
    return Promise.resolve(this.position);
  }

  savePosition(position: InventoryPositionRecord): Promise<void> {
    this.saveCalls += 1;
    this.position = position;
    return Promise.resolve();
  }

  appendStockMovement(): Promise<typeof movementId> {
    this.movementCalls += 1;
    return Promise.resolve(movementId);
  }

  appendOutboxEvent(_input: AppendOutboxEventInput): Promise<void> {
    if (this.outboxError) return Promise.reject(this.outboxError);
    this.outboxCalls += 1;
    return Promise.resolve();
  }
}

class StrictScopeTransactions implements TransactionManager {
  withinTransactionCalls = 0;
  withinActorCalls = 0;
  readonly enteredOperations: TransactionOperation[] = [];
  readonly rawQueries: string[] = [];
  readonly outerTransactions: TransactionContext[] = [];
  readonly scopedTransactions: TransactionContext[] = [];
  scopeError: Error | null = null;
  commitError: Error | null = null;

  withinTransaction<T>(_work: (context: TransactionContext) => Promise<T>): Promise<T> {
    this.withinTransactionCalls += 1;
    return Promise.reject(new Error("ReceiveStock must use withinActorTransaction"));
  }

  async withinActorTransaction<T>(
    _actor: typeof actorId,
    work: (context: TransactionContext) => Promise<T>,
  ): Promise<T> {
    this.withinActorCalls += 1;
    const outerTx: TransactionContext = {
      kind: "transaction",
      driver: { tag: "outer" },
      query: (statement: string) => {
        this.rawQueries.push(`outer:${statement}`);
        return Promise.reject(new Error(`Unexpected raw query on outer transaction: ${statement}`));
      },
      withOperationScope: <R>(
        operation: TransactionOperation,
        scopedWork: (scopedContext: TransactionContext) => Promise<R>,
      ): Promise<R> => {
        this.enteredOperations.push(operation);
        if (this.scopeError) return Promise.reject(this.scopeError);
        const scopedTx: TransactionContext = {
          kind: "transaction",
          driver: { tag: "scoped", operation },
          query: (statement: string) => {
            this.rawQueries.push(`scoped:${statement}`);
            return Promise.reject(new Error(`Unexpected raw query on scoped transaction: ${statement}`));
          },
          withOperationScope: () => Promise.reject(new Error("Unexpected nested scope inside ReceiveStock")),
        };
        this.scopedTransactions.push(scopedTx);
        return scopedWork(scopedTx);
      },
    };
    this.outerTransactions.push(outerTx);
    const result = await work(outerTx);
    if (this.commitError) throw this.commitError;
    return result;
  }
}

function createHarness(options: {
  readonly context?: ExecutionContext | null;
  readonly product?: ProductView | null;
  readonly catalogError?: Error;
} = {}) {
  const inventory = new RecordingInventoryRepository();
  const catalog = new RecordingCatalogRepository(
    options.product === undefined ? activeProduct : options.product,
    options.catalogError,
  );
  const transactions = new StrictScopeTransactions();
  const inventoryBoundTransactions: TransactionContext[] = [];
  const catalogBoundTransactions: TransactionContext[] = [];

  const catalogFactory: CatalogRepositoryFactory = {
    forTransaction: (tx: TransactionContext) => {
      catalogBoundTransactions.push(tx);
      return catalog;
    },
  };
  const inventoryFactory = {
    forTransaction: (tx: TransactionContext) => {
      inventoryBoundTransactions.push(tx);
      return inventory;
    },
  };
  const executionContext = options.context === undefined ? managerContext : options.context;
  const service = new ReceiveStock(
    { getExecutionContext: () => Promise.resolve(executionContext) },
    transactions,
    inventoryFactory,
    catalogFactory,
  );
  return { service, inventory, catalog, transactions, inventoryBoundTransactions, catalogBoundTransactions };
}

async function captureRejection(work: () => Promise<object | void>): Promise<Error | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function commitFailureCause(sqlState: string | undefined): Error {
  return sqlState ? createPgError(sqlState, `commit ${sqlState}`) : new Error("commit failed");
}

function observeCommitCause(typed: ReceiveStockError): readonly [ReceiveStockError["code"], string, string, string | undefined] {
  const cause = typed.cause;
  if (cause instanceof TransactionCommitError) return [typed.code, cause.phase, cause.reason, cause.code];
  return [typed.code, "unexpected", "unexpected", undefined];
}

function observePgFailure(sqlState: string, caught: Error | undefined, expectedCause: Error): readonly [string, string, boolean, boolean] {
  if (caught instanceof InventoryRepositoryError) return [sqlState, caught.code, caught.transactionAborted, caught.cause === expectedCause];
  return [sqlState, "UNEXPECTED", false, false];
}

async function claimWithFailingQuery(failure: Error, idempotencyKey: string): Promise<Error | undefined> {
  const tx: TransactionContext = {
    kind: "transaction",
    driver: {},
    query: () => Promise.reject(failure),
    withOperationScope: (_op, work) => work(tx),
  };
  try {
    await new DrizzleInventoryRepository(tx).claimIdempotency({
      businessId,
      operationNamespace: RECEIVE_STOCK_OPERATION_NAMESPACE,
      idempotencyKey,
      requestFingerprint: "fp",
      actorId,
    });
    return undefined;
  } catch (caught) {
    return caught instanceof Error ? caught : new Error(String(caught));
  }
}

function assertReceiveStockError(
  caught: Error | undefined,
  expectedCode: ReceiveStockError["code"],
  expectedCause: Error,
): ReceiveStockError {
  expect(caught).toBeInstanceOf(ReceiveStockError);
  if (!(caught instanceof ReceiveStockError)) throw new TypeError("Expected ReceiveStockError");
  expect(caught.code).toBe(expectedCode);
  expect(caught.cause).toBe(expectedCause);
  return caught;
}

describe("ReceiveStock typed operation scope pilot", () => {
  it("declares inventory.receive-stock scope with zero raw marker SQL and binds repositories to the scoped transaction", async () => {
    const h = createHarness();
    const result = await h.service.execute(command());

    expect(result).toEqual({
      businessId,
      locationId,
      productId,
      inventoryPositionId: positionId,
      stockMovementId: movementId,
      operationNamespace: RECEIVE_STOCK_OPERATION_NAMESPACE,
      idempotencyKey: "scope-receive-1",
      actorId,
      receivedQuantity: BigInt(10),
      onHandQuantity: BigInt(10),
      reservedQuantity: BigInt(0),
      availableQuantity: BigInt(10),
    });
    expect(h.transactions.withinActorCalls).toBe(1);
    expect(h.transactions.withinTransactionCalls).toBe(0);
    expect(h.transactions.enteredOperations).toEqual(["inventory.receive-stock"]);
    expect(h.transactions.rawQueries).toEqual([]);
    expect(h.inventoryBoundTransactions).toEqual([h.transactions.scopedTransactions[0]]);
    expect(h.catalogBoundTransactions).toEqual([h.transactions.scopedTransactions[0]]);
    expect(h.inventoryBoundTransactions[0]).not.toBe(h.transactions.outerTransactions[0]);
    expect(h.catalogBoundTransactions[0]).not.toBe(h.transactions.outerTransactions[0]);
  });

  it("replays committed idempotency outcome inside the scoped transaction without repeating writes", async () => {
    const h = createHarness();
    const first = await h.service.execute(command());
    const second = await h.service.execute(command());

    expect(second).toEqual(first);
    expect(h.transactions.enteredOperations).toEqual(["inventory.receive-stock", "inventory.receive-stock"]);
    expect(h.transactions.rawQueries).toEqual([]);
    expect(h.catalog.getProductCalls).toBe(1);
    expect(h.inventory.lockCalls).toBe(1);
    expect(h.inventory.saveCalls).toBe(1);
    expect(h.inventory.movementCalls).toBe(1);
    expect(h.inventory.outboxCalls).toBe(1);
    expect(h.inventory.completeCalls).toBe(1);
  });

  it("preserves pre-commit repository error codes and causes without misclassifying them as commit failures", async () => {
    const inventoryCases: ReadonlyArray<readonly [InventoryRepositoryErrorCode, ReceiveStockError["code"]]> = [
      ["IDEMPOTENCY_CONFLICT", "IDEMPOTENCY_CONFLICT"],
      ["NOT_AUTHORIZED", "NOT_AUTHORIZED"],
      ["INVALID_STATE", "INVALID_STATE"],
      ["PERSISTENCE_FAILED", "PERSISTENCE_FAILED"],
    ];
    for (const [repoCode, expectedCode] of inventoryCases) {
      const h = createHarness();
      const repoErr = new InventoryRepositoryError(repoCode, true);
      h.inventory.claimError = repoErr;
      const typed = assertReceiveStockError(await captureRejection(() => h.service.execute(command())), expectedCode, repoErr);
      expect(typed.cause).not.toBeInstanceOf(TransactionCommitError);
    }

    const outboxHarness = createHarness();
    const outboxErr = new InventoryRepositoryError("PERSISTENCE_FAILED", true);
    outboxHarness.inventory.outboxError = outboxErr;
    assertReceiveStockError(await captureRejection(() => outboxHarness.service.execute(command())), "PERSISTENCE_FAILED", outboxErr);
    expect(outboxHarness.inventory.completeCalls).toBe(0);

    const catalogCases: ReadonlyArray<readonly [CatalogRepositoryError["code"], ReceiveStockError["code"]]> = [
      ["NOT_AUTHORIZED", "NOT_AUTHORIZED"],
      ["INVALID_REFERENCE", "NOT_FOUND"],
      ["PERSISTENCE_FAILED", "PERSISTENCE_FAILED"],
    ];
    for (const [catCode, expectedCode] of catalogCases) {
      const catErr = new CatalogRepositoryError(catCode, true);
      const h = createHarness({ catalogError: catErr });
      assertReceiveStockError(await captureRejection(() => h.service.execute(command())), expectedCode, catErr);
    }
  });

  it("preserves TransactionScopeError causes distinctly from commit and repository errors", async () => {
    const scopeCodes: readonly TransactionScopeErrorCode[] = [
      "INVALID_OPERATION",
      "OVERLAPPING_SCOPE",
      "STALE_HANDLE",
      "CLEANUP_FAILED",
    ];
    for (const scopeCode of scopeCodes) {
      const h = createHarness();
      const scopeErr = new TransactionScopeError(scopeCode, `scope failed: ${scopeCode}`);
      h.transactions.scopeError = scopeErr;
      const typed = assertReceiveStockError(await captureRejection(() => h.service.execute(command())), "PERSISTENCE_FAILED", scopeErr);
      expect(typed.cause).toBeInstanceOf(TransactionScopeError);
      expect(typed.cause).not.toBeInstanceOf(TransactionCommitError);
    }
  });

  it("maps TransactionCommitError reasons cleanly and preserves commit-phase cause distinction", async () => {
    const commitCases: ReadonlyArray<readonly [TransactionCommitErrorReason, string | undefined, ReceiveStockError["code"]]> = [
      ["NOT_AUTHORIZED", "42501", "NOT_AUTHORIZED"],
      ["INVALID_STATE", "23514", "INVALID_STATE"],
      ["CONFLICT", "23505", "PERSISTENCE_FAILED"],
      ["CONFLICT", "40001", "PERSISTENCE_FAILED"],
      ["PERSISTENCE_FAILED", "53300", "PERSISTENCE_FAILED"],
    ];
    const observed: Array<readonly [ReceiveStockError["code"], string, string, string | undefined]> = [];
    for (const [reason, sqlState, expectedCode] of commitCases) {
      const h = createHarness();
      const commitErr = new TransactionCommitError(reason, "Transaction commit failed", {
        code: sqlState,
        cause: commitFailureCause(sqlState),
      });
      h.transactions.commitError = commitErr;
      const typed = assertReceiveStockError(await captureRejection(() => h.service.execute(command())), expectedCode, commitErr);
      observed.push(observeCommitCause(typed));
    }
    expect(observed).toEqual([
      ["NOT_AUTHORIZED", "commit", "NOT_AUTHORIZED", "42501"],
      ["INVALID_STATE", "commit", "INVALID_STATE", "23514"],
      ["PERSISTENCE_FAILED", "commit", "CONFLICT", "23505"],
      ["PERSISTENCE_FAILED", "commit", "CONFLICT", "40001"],
      ["PERSISTENCE_FAILED", "commit", "PERSISTENCE_FAILED", "53300"],
    ]);
  });

  it("DrizzleInventoryRepository preserves PostgresError causes across mapped SQLSTATE codes", async () => {
    const observed: Array<readonly [string, string, boolean, boolean]> = [];
    for (const sqlState of ["42501", "23514", "22P02", "23505"]) {
      const pgErr = createPgError(sqlState, `pg ${sqlState}`);
      const caught = await claimWithFailingQuery(pgErr, `pg-${sqlState}`);
      observed.push(observePgFailure(sqlState, caught, pgErr));
    }
    expect(observed).toEqual([
      ["42501", "NOT_AUTHORIZED", true, true],
      ["23514", "INVALID_STATE", true, true],
      ["22P02", "INVALID_STATE", true, true],
      ["23505", "PERSISTENCE_FAILED", true, true],
    ]);
  });

  it("rejects missing or inactive products, invalid rehydrated position state, and quantity overflow inside scope", async () => {
    const missingHarness = createHarness({ product: null });
    await expect(missingHarness.service.execute(command())).rejects.toEqual(new ReceiveStockError("NOT_FOUND"));
    expect(missingHarness.transactions.enteredOperations).toEqual(["inventory.receive-stock"]);

    const archivedHarness = createHarness({ product: { ...activeProduct, archivedAt: new Date("2026-01-01T00:00:00Z") } });
    await expect(archivedHarness.service.execute(command())).rejects.toEqual(new ReceiveStockError("NOT_FOUND"));

    const invalidPosHarness = createHarness();
    invalidPosHarness.inventory.position = {
      id: positionId,
      state: { businessId, productId, locationId, onHandQuantity: BigInt(1), reservedQuantity: BigInt(5) },
    };
    await expect(invalidPosHarness.service.execute(command())).rejects.toEqual(new ReceiveStockError("INVALID_STATE"));

    const overflowHarness = createHarness();
    overflowHarness.inventory.position = {
      id: positionId,
      state: { businessId, productId, locationId, onHandQuantity: BigInt("9223372036854775807"), reservedQuantity: BigInt(0) },
    };
    await expect(overflowHarness.service.execute(command({ quantity: BigInt(1) }))).rejects.toEqual(
      new ReceiveStockError("VALIDATION_FAILED"),
    );
  });

  it("DrizzleInventoryRepository rethrows TransactionScopeError directly without wrapping", async () => {
    const scopeErr = new TransactionScopeError("OVERLAPPING_SCOPE", "outer handle used during active scope");
    const caught = await claimWithFailingQuery(scopeErr, "scope-err");
    expect(caught).toBe(scopeErr);
  });
});
