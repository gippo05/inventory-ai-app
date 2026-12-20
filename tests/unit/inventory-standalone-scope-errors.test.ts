import { describe, expect, it } from "vitest";

import {
  CatalogRepositoryError,
  asBundleId,
  asProductId,
  type CatalogRepository,
  type CatalogRepositoryFactory,
} from "../../src/modules/catalog";
import {
  AdjustStock,
  AdjustStockError,
  ConsumeStock,
  InventoryRepositoryError,
  ReleaseStock,
  ReserveBundleStock,
  ReserveStock,
  StockReservationError,
  asStockReservationId,
  type StockReservationRepository,
  type StockReservationRepositoryFactory,
} from "../../src/modules/inventory";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import {
  TransactionCommitError,
  TransactionScopeError,
  type TransactionCommitErrorReason,
  type TransactionContext,
  type TransactionManager,
  type TransactionScopeErrorCode,
} from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000301");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000302");
const locationId = asLocationId("00000000-0000-4000-8000-000000000303");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000304");
const productId = asProductId("00000000-0000-4000-8000-000000000310");
const bundleId = asBundleId("00000000-0000-4000-8000-000000000311");
const reservationId = asStockReservationId("00000000-0000-4000-8000-000000000312");

const managerContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "MANAGER" };
const unused = () => Promise.reject(new Error("Unused"));

interface FaultConfig {
  readonly scopeError?: Error;
  readonly commitError?: Error;
  readonly repoError?: Error;
  readonly catalogError?: Error;
}

function createFaultyTransactions(faults: FaultConfig): TransactionManager {
  const run = async <T>(work: (tx: TransactionContext) => Promise<T>): Promise<T> => {
    const outerTx: TransactionContext = {
      kind: "transaction", driver: {},
      query: () => Promise.reject(new Error("Unexpected raw query")),
      withOperationScope: (_operation, scopedWork) => {
        if (faults.scopeError) return Promise.reject(faults.scopeError);
        const scopedTx: TransactionContext = {
          kind: "transaction", driver: {},
          query: () => Promise.reject(new Error("Unexpected scoped raw query")),
          withOperationScope: () => Promise.reject(new Error("Unexpected nested scope")),
        };
        return scopedWork(scopedTx);
      },
    };
    const result = await work(outerTx);
    if (faults.commitError) throw faults.commitError;
    return result;
  };
  return { withinTransaction: run, withinActorTransaction: (_actor, work) => run(work) };
}

function createFaultyInventoryRepo(faults: FaultConfig): StockReservationRepository {
  const claimIdempotency = () => {
    if (faults.repoError) return Promise.reject(faults.repoError);
    if (faults.commitError) {
      return Promise.resolve({ kind: "COMMITTED" as const, record: { id: "rec", requestFingerprint: "mismatch", outcome: null } });
    }
    return Promise.resolve({ kind: "CLAIMED" as const, recordId: "rec-1" });
  };
  return {
    claimIdempotency, completeIdempotency: () => Promise.resolve(),
    lockOrCreatePosition: unused, savePosition: unused, appendStockMovement: unused, appendOutboxEvent: unused,
    findReservationBySource: () => Promise.resolve(null),
    lockReservationsBySource: unused, createReservation: unused, lockReservation: unused, updateReservationStatus: unused,
  };
}

function createFaultyCatalogRepo(faults: FaultConfig): CatalogRepository {
  const failOrNull = () => (faults.catalogError ? Promise.reject(faults.catalogError) : Promise.resolve(null));
  return {
    createProduct: unused, lockProduct: unused, lockProductForCommerce: unused, updateProduct: unused,
    archiveProduct: unused, createBundle: unused, lockBundle: unused, lockBundleForCommerce: unused,
    updateBundle: unused, archiveBundle: unused, replaceBundleComponents: unused, listProducts: unused,
    listBundles: unused, listPriceHistory: unused, getProduct: failOrNull, getBundle: failOrNull,
  };
}

function createCommitTriggeringTransactions(commitError: Error): TransactionManager {
  const run = <T>(work: (tx: TransactionContext) => Promise<T>): Promise<T> => {
    const outerTx: TransactionContext = {
      kind: "transaction", driver: {},
      query: () => Promise.reject(new Error("Unexpected raw query")),
      withOperationScope: async (_operation, scopedWork) => {
        const scopedTx: TransactionContext = {
          kind: "transaction", driver: {},
          query: () => Promise.reject(new Error("Unexpected scoped raw query")),
          withOperationScope: () => Promise.reject(new Error("Unexpected nested scope")),
        };
        try {
          return await scopedWork(scopedTx);
        } catch {
          throw commitError;
        }
      },
    };
    return work(outerTx);
  };
  return { withinTransaction: run, withinActorTransaction: (_actor, work) => run(work) };
}

function createServices(faults: FaultConfig, forceCommitError?: Error) {
  const transactions = forceCommitError ? createCommitTriggeringTransactions(forceCommitError) : createFaultyTransactions(faults);
  const invRepo = createFaultyInventoryRepo(faults);
  const catRepo = createFaultyCatalogRepo(faults);
  const invFactory: StockReservationRepositoryFactory = { forTransaction: () => invRepo };
  const catFactory: CatalogRepositoryFactory = { forTransaction: () => catRepo };
  const ctx = { getExecutionContext: () => Promise.resolve(managerContext) };
  return {
    adjust: new AdjustStock(ctx, transactions, invFactory, catFactory),
    reserve: new ReserveStock(ctx, transactions, invFactory, catFactory),
    reserveBundle: new ReserveBundleStock(ctx, transactions, invFactory, catFactory),
    release: new ReleaseStock(ctx, transactions, invFactory),
    consume: new ConsumeStock(ctx, transactions, invFactory),
  };
}

async function captureError<T>(work: () => Promise<T>): Promise<Error | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

function runAllFive(services: ReturnType<typeof createServices>) {
  return Promise.all([
    captureError(() => services.adjust.execute({ businessId, locationId, productId, quantityDelta: BigInt(1), idempotencyKey: "k-adj" })),
    captureError(() => services.reserve.execute({ businessId, locationId, productId, quantity: BigInt(1), sourceNamespace: "orders", sourceReference: "o-1", idempotencyKey: "k-res" })),
    captureError(() => services.reserveBundle.execute({ businessId, locationId, bundleId, quantity: BigInt(1), sourceNamespace: "orders", sourceReference: "o-2", idempotencyKey: "k-bun" })),
    captureError(() => services.release.execute({ businessId, locationId, reservationId, idempotencyKey: "k-rel" })),
    captureError(() => services.consume.execute({ businessId, locationId, reservationId, idempotencyKey: "k-con" })),
  ]);
}

function describeFailure(err: Error | undefined, expectedCause: Error) {
  if (err instanceof AdjustStockError) {
    return { kind: "AdjustStockError", code: err.code, sameCause: err.cause === expectedCause, isCommitCause: err.cause instanceof TransactionCommitError };
  }
  if (err instanceof StockReservationError) {
    return { kind: "StockReservationError", code: err.code, sameCause: err.cause === expectedCause, isCommitCause: err.cause instanceof TransactionCommitError };
  }
  return { kind: err?.name ?? "NONE", code: "NONE", sameCause: false, isCommitCause: false };
}

async function observeCommitReason(reason: TransactionCommitErrorReason, sqlState: string) {
  const commitErr = new TransactionCommitError(reason, "commit failed", { code: sqlState, cause: new Error(sqlState) });
  const errors = await runAllFive(createServices({}, commitErr));
  return errors.map((err) => describeFailure(err, commitErr));
}

async function observeScopeCode(scopeCode: TransactionScopeErrorCode) {
  const scopeErr = new TransactionScopeError(scopeCode, `scope ${scopeCode}`);
  const errors = await runAllFive(createServices({ scopeError: scopeErr }));
  return errors.map((err) => describeFailure(err, scopeErr));
}

function expectedAllFive(code: string, isCommitCause: boolean) {
  return [
    { kind: "AdjustStockError", code, sameCause: true, isCommitCause },
    { kind: "StockReservationError", code, sameCause: true, isCommitCause },
    { kind: "StockReservationError", code, sameCause: true, isCommitCause },
    { kind: "StockReservationError", code, sameCause: true, isCommitCause },
    { kind: "StockReservationError", code, sameCause: true, isCommitCause },
  ];
}

describe("Standalone inventory commands TransactionCommitError mapping", () => {
  it("maps NOT_AUTHORIZED, INVALID_STATE, CONFLICT, and PERSISTENCE_FAILED commit errors with cause preserved", async () => {
    const [notAuth, invalid, conflict, persist] = await Promise.all([
      observeCommitReason("NOT_AUTHORIZED", "42501"),
      observeCommitReason("INVALID_STATE", "23514"),
      observeCommitReason("CONFLICT", "23505"),
      observeCommitReason("PERSISTENCE_FAILED", "53300"),
    ]);
    expect(notAuth).toEqual(expectedAllFive("NOT_AUTHORIZED", true));
    expect(invalid).toEqual(expectedAllFive("INVALID_STATE", true));
    expect(conflict).toEqual(expectedAllFive("PERSISTENCE_FAILED", true));
    expect(persist).toEqual(expectedAllFive("PERSISTENCE_FAILED", true));
  });
});

describe("Standalone inventory commands TransactionScopeError and repository cause preservation", () => {
  it("maps TransactionScopeError codes to PERSISTENCE_FAILED with original scope cause across all five commands", async () => {
    const results = await Promise.all([
      observeScopeCode("OVERLAPPING_SCOPE"),
      observeScopeCode("STALE_HANDLE"),
      observeScopeCode("CLEANUP_FAILED"),
      observeScopeCode("INVALID_OPERATION"),
    ]);
    expect(results).toEqual([
      expectedAllFive("PERSISTENCE_FAILED", false),
      expectedAllFive("PERSISTENCE_FAILED", false),
      expectedAllFive("PERSISTENCE_FAILED", false),
      expectedAllFive("PERSISTENCE_FAILED", false),
    ]);
  });

  it("preserves InventoryRepositoryError and CatalogRepositoryError causes across mapped codes", async () => {
    const invErr = new InventoryRepositoryError("IDEMPOTENCY_CONFLICT", false, { cause: new Error("dup") });
    const invObserved = (await runAllFive(createServices({ repoError: invErr }))).map((err) => describeFailure(err, invErr));
    expect(invObserved).toEqual(expectedAllFive("IDEMPOTENCY_CONFLICT", false));

    const catErr = new CatalogRepositoryError("INVALID_REFERENCE", true);
    const catServices = createServices({ catalogError: catErr });
    const catErrors = await Promise.all([
      captureError(() => catServices.adjust.execute({ businessId, locationId, productId, quantityDelta: BigInt(1), idempotencyKey: "cat-1" })),
      captureError(() => catServices.reserve.execute({ businessId, locationId, productId, quantity: BigInt(1), sourceNamespace: "orders", sourceReference: "o-cat", idempotencyKey: "cat-2" })),
      captureError(() => catServices.reserveBundle.execute({ businessId, locationId, bundleId, quantity: BigInt(1), sourceNamespace: "orders", sourceReference: "o-cat-b", idempotencyKey: "cat-3" })),
    ]);
    expect(catErrors.map((err) => describeFailure(err, catErr))).toEqual([
      { kind: "AdjustStockError", code: "NOT_FOUND", sameCause: true, isCommitCause: false },
      { kind: "StockReservationError", code: "NOT_FOUND", sameCause: true, isCommitCause: false },
      { kind: "StockReservationError", code: "NOT_FOUND", sameCause: true, isCommitCause: false },
    ]);
  });
});
