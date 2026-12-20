import postgres from "postgres";
import { describe, expect, it } from "vitest";

import { asProductId } from "../../src/modules/catalog";
import {
  FULFILL_WHOLESALE_OPERATION_MARKER, InventoryRepositoryError, RELEASE_WHOLESALE_OPERATION_MARKER,
  RESERVE_WHOLESALE_OPERATION_MARKER, TransactionBoundWholesaleInventoryCommerceWriterFactory,
  WHOLESALE_RESERVATION_SOURCE_NAMESPACE, WholesaleInventoryCommerceWriterError,
  asInventoryPositionId, asStockMovementId, asStockReservationId,
  type InventoryRepositoryErrorCode, type StockReservationRecord, type StockReservationRepository,
  type WholesaleInventoryCommerceWriterErrorCode, type WholesaleInventoryCommerceWriterFactory,
  type WholesaleReservationCommitment,
} from "../../src/modules/inventory";
import {
  CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE, CancelWholesaleOrder, CancelWholesaleOrderError,
  FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE, FulfillWholesaleOrder, FulfillWholesaleOrderError,
  SalesRepositoryError, asOrderId,
  type Order, type SalesRepository, type SalesRepositoryErrorCode, type WholesaleOrderLifecycleErrorCode,
} from "../../src/modules/sales";
import { postgresErrorCode } from "../../src/shared/infrastructure/database/postgres-error";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import {
  TransactionCommitError, TransactionScopeError,
  type TransactionCommitErrorReason, type TransactionContext, type TransactionManager,
  type TransactionOperation, type TransactionScopeErrorCode,
} from "../../src/shared/primitives/transaction";

const actorId = asActorId("00000000-0000-4000-8000-000000000701");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000702");
const locationId = asLocationId("00000000-0000-4000-8000-000000000703");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000704");
const orderId = asOrderId("00000000-0000-4000-8000-000000000705");
const productId = asProductId("00000000-0000-4000-8000-000000000706");
const positionId = asInventoryPositionId("00000000-0000-4000-8000-000000000707");
const reservationId = asStockReservationId("00000000-0000-4000-8000-000000000708");
const movementId = asStockMovementId("00000000-0000-4000-8000-000000000709");
const claimRecordId = "00000000-0000-4000-8000-000000000710";
const fixedClock = { now: () => new Date("2026-12-20T12:00:00.000Z") };
const managerContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "MANAGER" };
const unused = () => Promise.reject(new Error("Unused"));

type LifecycleMode = "FULFILL" | "CANCEL";
type LifecycleFailure = FulfillWholesaleOrderError | CancelWholesaleOrderError;

interface FaultConfig {
  readonly commitError?: Error;
  readonly salesError?: Error;
  readonly inventoryError?: Error;
  readonly writerError?: Error;
  readonly scopeErrorOnOperation?: Partial<Record<TransactionOperation, Error>>;
  readonly reservationsOverride?: readonly StockReservationRecord[];
  readonly reservedQty?: bigint;
  readonly createCreated?: boolean;
}

function makePgError(code: string, message: string): postgres.PostgresError {
  const err = new postgres.PostgresError(message);
  err.code = code;
  return err;
}
function createFaultContext(config: FaultConfig): TransactionContext {
  return {
    kind: "transaction", driver: {}, query: () => Promise.resolve([]),
    withOperationScope<T>(operation: TransactionOperation, work: (scoped: TransactionContext) => Promise<T>): Promise<T> {
      const injected = config.scopeErrorOnOperation?.[operation];
      if (injected) return Promise.reject(injected);
      return work(createFaultContext(config));
    },
  };
}

function createFaultSalesRepo(config: FaultConfig): SalesRepository {
  const order: Order = {
    id: orderId, businessId, locationId, channel: "WHOLESALE", paymentTerms: "COD",
    fulfillmentStatus: "RESERVED", totalAmount: Money.fromMinorUnits(BigInt(1500), "PHP"),
    createdBy: actorId, createdAt: new Date("2026-12-20T10:00:00.000Z"), fulfilledAt: null,
  };
  return {
    claimIdempotency: () => Promise.resolve({ kind: "CLAIMED", recordId: claimRecordId }),
    completeIdempotency: () => Promise.resolve(),
    createOrder: unused, createOrderItems: unused, createPayments: unused,
    lockOrderForWholesale: () => (config.salesError ? Promise.reject(config.salesError) : Promise.resolve(order)),
    listOrderPayments: () => Promise.resolve([]),
    markWholesaleFulfilled: () => Promise.resolve(),
    markWholesaleCancelled: () => Promise.resolve(),
    appendOutboxEvent: () => Promise.resolve(),
  };
}

function createFaultReservationRepo(config: FaultConfig): StockReservationRepository {
  const active: StockReservationRecord = {
    id: reservationId, businessId, inventoryPositionId: positionId, productId, locationId,
    quantity: BigInt(2), sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE, sourceReference: orderId,
    sourceLineReference: "line-1", status: "ACTIVE", consumedStockMovementId: null, actorId,
  };
  return {
    claimIdempotency: unused, completeIdempotency: unused, appendOutboxEvent: unused,
    findReservationBySource: unused, lockReservation: unused,
    lockOrCreatePosition: () => Promise.resolve({
      id: positionId, state: { businessId, locationId, productId, onHandQuantity: BigInt(10), reservedQuantity: config.reservedQty ?? BigInt(2) },
    }),
    savePosition: () => Promise.resolve(),
    appendStockMovement: () => (config.inventoryError ? Promise.reject(config.inventoryError) : Promise.resolve(movementId)),
    lockReservationsBySource: () => Promise.resolve(config.reservationsOverride ?? [active]),
    createReservation: () => Promise.resolve({ created: config.createCreated ?? true, record: active }),
    updateReservationStatus: (_b, _id, status, mv) =>
      (config.inventoryError ? Promise.reject(config.inventoryError) : Promise.resolve({ ...active, status, consumedStockMovementId: mv })),
  };
}

function createWriterForConfig(cfg: FaultConfig) {
  return new TransactionBoundWholesaleInventoryCommerceWriterFactory({
    forTransaction: () => createFaultReservationRepo(cfg),
  }).forTransaction(createFaultContext(cfg));
}
function createReserveWriterWithFault(injected: Error) {
  return createWriterForConfig({ scopeErrorOnOperation: { [RESERVE_WHOLESALE_OPERATION_MARKER]: injected } });
}

async function runFailingLifecycle(mode: LifecycleMode, key: string, config: FaultConfig): Promise<LifecycleFailure> {
  const manager: TransactionManager = {
    withinTransaction: unused,
    async withinActorTransaction<T>(_actor: typeof actorId, work: (tx: TransactionContext) => Promise<T>): Promise<T> {
      const result = await work(createFaultContext(config));
      if (config.commitError) throw config.commitError;
      return result;
    },
  };
  const salesFactory = { forTransaction: () => createFaultSalesRepo(config) };
  const writerFactory: WholesaleInventoryCommerceWriterFactory = config.writerError
    ? {
      forTransaction: () => ({
        reserveWholesale: () => Promise.reject(config.writerError),
        fulfillWholesaleReservations: () => Promise.reject(config.writerError),
        releaseWholesaleReservations: () => Promise.reject(config.writerError),
      }),
    }
    : new TransactionBoundWholesaleInventoryCommerceWriterFactory({ forTransaction: () => createFaultReservationRepo(config) });
  const contexts = { getExecutionContext: () => Promise.resolve(managerContext) };
  const service = mode === "FULFILL"
    ? new FulfillWholesaleOrder(contexts, manager, salesFactory, writerFactory, fixedClock)
    : new CancelWholesaleOrder(contexts, manager, salesFactory, writerFactory, fixedClock);
  try {
    await service.execute({ orderId, idempotencyKey: key });
  } catch (error) {
    if (mode === "FULFILL" && error instanceof FulfillWholesaleOrderError) return error;
    if (mode === "CANCEL" && error instanceof CancelWholesaleOrderError) return error;
    throw new TypeError(`Unexpected error type for ${mode}: ${String(error)}`, { cause: error });
  }
  throw new Error(`Expected ${mode} to fail for ${key}`);
}

function mapCases<T, R>(
  items: readonly T[],
  build: (item: T) => { readonly mode: LifecycleMode; readonly key: string; readonly config: FaultConfig; readonly project: (f: LifecycleFailure) => R },
): Promise<readonly R[]> {
  return Promise.all(items.map(async (item) => {
    const spec = build(item);
    return spec.project(await runFailingLifecycle(spec.mode, spec.key, spec.config));
  }));
}
function expectWriterCause(failure: LifecycleFailure): WholesaleInventoryCommerceWriterError {
  if (!(failure.cause instanceof WholesaleInventoryCommerceWriterError)) throw new TypeError("Expected WholesaleInventoryCommerceWriterError cause");
  return failure.cause;
}
function expectCommitCause(failure: LifecycleFailure): TransactionCommitError {
  if (!(failure.cause instanceof TransactionCommitError)) throw new TypeError("Expected TransactionCommitError cause");
  return failure.cause;
}
async function captureWriterFailure(
  work: () => Promise<readonly WholesaleReservationCommitment[]>,
): Promise<WholesaleInventoryCommerceWriterError> {
  try {
    await work();
  } catch (error) {
    if (error instanceof WholesaleInventoryCommerceWriterError) return error;
    throw new TypeError(`Expected WholesaleInventoryCommerceWriterError, got ${String(error)}`, { cause: error });
  }
  throw new Error("Expected writer failure");
}

describe("WholesaleOrderLifecycle repository & writer error mapping", () => {
  it("preserves cause and SQLSTATE across SalesRepositoryError, InventoryRepositoryError, and direct writer errors", async () => {
    const salesCases: readonly (readonly [LifecycleMode, SalesRepositoryErrorCode, string, WholesaleOrderLifecycleErrorCode])[] = [
      ["FULFILL", "IDEMPOTENCY_CONFLICT", "23505", "IDEMPOTENCY_CONFLICT"],
      ["FULFILL", "NOT_AUTHORIZED", "42501", "NOT_AUTHORIZED"],
      ["FULFILL", "INVALID_STATE", "23514", "INVALID_FULFILLMENT_STATE"],
      ["CANCEL", "PERSISTENCE_FAILED", "57014", "PERSISTENCE_FAILED"],
    ];
    const salesRuns = await mapCases(salesCases, ([mode, code, sqlState]) => {
      const repoErr = new SalesRepositoryError(code, true, { cause: makePgError(sqlState, `sales-${code}`) });
      return { mode, key: `sales-${mode}-${code}`, config: { salesError: repoErr }, project: (f) => [f.code, f.cause === repoErr, postgresErrorCode(f)] as const };
    });
    expect(salesRuns).toEqual(salesCases.map(([, , sqlState, expected]) => [expected, true, sqlState]));

    const invCases: readonly (readonly [LifecycleMode, InventoryRepositoryErrorCode, string, WholesaleOrderLifecycleErrorCode])[] = [
      ["FULFILL", "NOT_AUTHORIZED", "42501", "NOT_AUTHORIZED"],
      ["FULFILL", "INVALID_STATE", "23514", "INVALID_FULFILLMENT_STATE"],
      ["CANCEL", "IDEMPOTENCY_CONFLICT", "23505", "PERSISTENCE_FAILED"],
      ["CANCEL", "PERSISTENCE_FAILED", "57014", "PERSISTENCE_FAILED"],
    ];
    const invRuns = await mapCases(invCases, ([mode, code, sqlState]) => {
      const invErr = new InventoryRepositoryError(code, true, { cause: makePgError(sqlState, `inv-${code}`) });
      return {
        mode, key: `inv-${mode}-${code}`, config: { inventoryError: invErr },
        project: (f) => { const w = expectWriterCause(f); return [f.code, w.transactionAborted, w.cause === invErr, postgresErrorCode(f)] as const; },
      };
    });
    expect(invRuns).toEqual(invCases.map(([, , sqlState, expected]) => [expected, true, true, sqlState]));

    const writerCases: readonly (readonly [WholesaleInventoryCommerceWriterErrorCode, WholesaleOrderLifecycleErrorCode])[] = [
      ["NOT_AUTHORIZED", "NOT_AUTHORIZED"], ["INSUFFICIENT_AVAILABLE", "INVALID_FULFILLMENT_STATE"],
      ["INVALID_STATE", "INVALID_FULFILLMENT_STATE"], ["VALIDATION_FAILED", "PERSISTENCE_FAILED"], ["PERSISTENCE_FAILED", "PERSISTENCE_FAILED"],
    ];
    const writerRuns = await mapCases(writerCases, ([writerCode]) => {
      const writerErr = new WholesaleInventoryCommerceWriterError(writerCode, false);
      return { mode: "FULFILL", key: `writer-${writerCode}`, config: { writerError: writerErr }, project: (f) => [f.code, f.cause === writerErr] as const };
    });
    expect(writerRuns).toEqual(writerCases.map(([, expected]) => [expected, true]));
  });
});

describe("WholesaleOrderLifecycle TransactionScopeError & TransactionCommitError mapping", () => {
  it("rethrows TransactionScopeError from writer and maps outer/nested scope errors to PERSISTENCE_FAILED", async () => {
    const scopeCodes: readonly TransactionScopeErrorCode[] = ["INVALID_OPERATION", "OVERLAPPING_SCOPE", "STALE_HANDLE", "CLEANUP_FAILED"];
    const runScope = (mode: LifecycleMode, op: TransactionOperation) => mapCases(scopeCodes, (code) => {
      const err = new TransactionScopeError(code, `${op}-${code}`);
      return { mode, key: `${mode}-${op}-${code}`, config: { scopeErrorOnOperation: { [op]: err } }, project: (f) => [f.code, f.cause === err, f.cause instanceof TransactionCommitError] as const };
    });
    expect(await runScope("FULFILL", FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE)).toEqual(scopeCodes.map(() => ["PERSISTENCE_FAILED", true, false]));
    expect(await runScope("FULFILL", FULFILL_WHOLESALE_OPERATION_MARKER)).toEqual(scopeCodes.map(() => ["PERSISTENCE_FAILED", true, false]));
    expect(await runScope("CANCEL", CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE)).toEqual(scopeCodes.map(() => ["PERSISTENCE_FAILED", true, false]));
    expect(await runScope("CANCEL", RELEASE_WHOLESALE_OPERATION_MARKER)).toEqual(scopeCodes.map(() => ["PERSISTENCE_FAILED", true, false]));

    const directScopeErr = new TransactionScopeError("OVERLAPPING_SCOPE", "direct-reserve");
    await expect(createReserveWriterWithFault(directScopeErr).reserveWholesale({
      executionContext: managerContext, sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
      sourceReference: orderId, demands: [{ productId, quantity: BigInt(1), sourceLineReference: "l1" }],
    })).rejects.toBe(directScopeErr);
  });

  it("maps TransactionCommitError reasons cleanly for FulfillWholesaleOrder and CancelWholesaleOrder", async () => {
    const commitCases: readonly (readonly [LifecycleMode, TransactionCommitErrorReason, string, WholesaleOrderLifecycleErrorCode])[] = [
      ["FULFILL", "NOT_AUTHORIZED", "42501", "NOT_AUTHORIZED"], ["FULFILL", "INVALID_STATE", "23514", "INVALID_STATE"],
      ["FULFILL", "CONFLICT", "23505", "PERSISTENCE_FAILED"], ["CANCEL", "INVALID_STATE", "23514", "INVALID_STATE"],
      ["CANCEL", "PERSISTENCE_FAILED", "53300", "PERSISTENCE_FAILED"],
    ];
    const observed = await mapCases(commitCases, ([mode, reason, sqlState]) => {
      const commitErr = new TransactionCommitError(reason, "Transaction commit failed", { code: sqlState, cause: makePgError(sqlState, `commit-${sqlState}`) });
      return {
        mode, key: `commit-${mode}-${reason}-${sqlState}`, config: { commitError: commitErr },
        project: (f) => { const c = expectCommitCause(f); return [f.code, c === commitErr, c.phase, c.reason, c.code, postgresErrorCode(f)] as const; },
      };
    });
    expect(observed).toEqual(commitCases.map(([, reason, sqlState, expected]) => [expected, true, "commit", reason, sqlState, sqlState]));
  });
});

describe("WholesaleReservations nested setup fault parity", () => {
  it("preserves PostgresError cause and transactionAborted parity on nested wholesale setup faults", async () => {
    const setupPgErr = makePgError("57014", "nested wholesale setup cancelled");
    const fulfillErr = await runFailingLifecycle("FULFILL", "nested-setup-57014", { scopeErrorOnOperation: { [FULFILL_WHOLESALE_OPERATION_MARKER]: setupPgErr } });
    const wrapped = expectWriterCause(fulfillErr);
    expect([fulfillErr.code, wrapped.code, wrapped.transactionAborted, wrapped.cause === setupPgErr, postgresErrorCode(fulfillErr)]).toEqual([
      "PERSISTENCE_FAILED", "PERSISTENCE_FAILED", true, true, "57014",
    ]);

    const plainErr = new Error("plain failure");
    const lookAlikeErr = Object.assign(new Error("lookalike"), { code: "57014" });
    const reserveCmd = {
      executionContext: managerContext, sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
      sourceReference: orderId, demands: [{ productId, quantity: BigInt(1), sourceLineReference: "l1" }],
    };
    const [pgW, plainW, lookW] = await Promise.all([
      captureWriterFailure(() => createReserveWriterWithFault(setupPgErr).reserveWholesale(reserveCmd)),
      captureWriterFailure(() => createReserveWriterWithFault(plainErr).reserveWholesale(reserveCmd)),
      captureWriterFailure(() => createReserveWriterWithFault(lookAlikeErr).reserveWholesale(reserveCmd)),
    ]);
    expect([pgW.code, pgW.transactionAborted, pgW.cause === setupPgErr]).toEqual(["PERSISTENCE_FAILED", true, true]);
    expect([plainW.code, plainW.transactionAborted, plainW.cause === plainErr]).toEqual(["PERSISTENCE_FAILED", false, true]);
    expect([lookW.code, lookW.transactionAborted, lookW.cause === lookAlikeErr]).toEqual(["PERSISTENCE_FAILED", false, true]);
  });

  it("rejects empty, cross-location, non-active, over-reserved, insufficient-available, and duplicate-create reservation states", async () => {
    const baseRes: StockReservationRecord = { id: reservationId, businessId, inventoryPositionId: positionId, productId, locationId, quantity: BigInt(2), sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE, sourceReference: orderId, sourceLineReference: "l1", status: "ACTIVE", consumedStockMovementId: null, actorId };
    const rel = { executionContext: managerContext, sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE, sourceReference: orderId };
    const res = { ...rel, demands: [{ productId, quantity: BigInt(2), sourceLineReference: "l1" }] };
    const codes = await Promise.all([
      captureWriterFailure(() => createWriterForConfig({ reservationsOverride: [] }).releaseWholesaleReservations(rel)),
      captureWriterFailure(() => createWriterForConfig({ reservationsOverride: [{ ...baseRes, locationId: asLocationId("00000000-0000-4000-8000-000000000799") }] }).releaseWholesaleReservations(rel)),
      captureWriterFailure(() => createWriterForConfig({ reservationsOverride: [{ ...baseRes, status: "CONSUMED" }] }).releaseWholesaleReservations(rel)),
      captureWriterFailure(() => createWriterForConfig({ reservedQty: BigInt(0) }).releaseWholesaleReservations(rel)),
      captureWriterFailure(() => createWriterForConfig({ reservationsOverride: [], reservedQty: BigInt(9) }).reserveWholesale(res)),
      captureWriterFailure(() => createWriterForConfig({ reservationsOverride: [], createCreated: false }).reserveWholesale(res)),
    ]);
    expect(codes.map((c) => c.code)).toEqual(["INVALID_STATE", "NOT_AUTHORIZED", "INVALID_STATE", "INVALID_STATE", "INSUFFICIENT_AVAILABLE", "INVALID_STATE"]);
  });
});
