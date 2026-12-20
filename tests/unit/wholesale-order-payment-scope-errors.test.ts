import postgres from "postgres";
import { describe, expect, it } from "vitest";

import {
  CatalogRepositoryError, asProductId,
  type CatalogCommerceReaderFactory, type CatalogRepositoryErrorCode,
} from "../../src/modules/catalog";
import {
  RESERVE_WHOLESALE_OPERATION_MARKER, TransactionBoundWholesaleInventoryCommerceWriterFactory,
  WholesaleInventoryCommerceWriterError, asInventoryPositionId, asStockReservationId,
  type StockReservationRepository, type WholesaleInventoryCommerceWriterErrorCode,
  type WholesaleInventoryCommerceWriterFactory,
} from "../../src/modules/inventory";
import {
  CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE, CreateWholesaleOrder, CreateWholesaleOrderError,
  RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE, RecordOrderPayment, RecordOrderPaymentError,
  SalesRepositoryError, asOrderId,
  type CreateWholesaleOrderErrorCode, type Order, type RecordOrderPaymentErrorCode,
  type SalesRepository, type SalesRepositoryErrorCode,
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

const actorId = asActorId("00000000-0000-4000-8000-000000000821");
const businessId = asBusinessId("00000000-0000-4000-8000-000000000822");
const locationId = asLocationId("00000000-0000-4000-8000-000000000823");
const membershipId = asMembershipId("00000000-0000-4000-8000-000000000824");
const orderId = asOrderId("00000000-0000-4000-8000-000000000825");
const productId = asProductId("00000000-0000-4000-8000-000000000826");
const positionId = asInventoryPositionId("00000000-0000-4000-8000-000000000827");
const fixedClock = { now: () => new Date("2026-12-21T01:00:00.000Z") };
const managerContext: ExecutionContext = { actorId, businessId, locationId, membershipId, role: "MANAGER" };
const php = (minor: number | bigint) => Money.fromMinorUnits(BigInt(minor), "PHP");
const unused = () => Promise.reject(new Error("Unused"));

interface FaultConfig {
  readonly commitError?: Error;
  readonly salesError?: Error;
  readonly catalogError?: Error;
  readonly writerError?: Error;
  readonly nonError?: string;
  readonly scopeErrorOnOperation?: Partial<Record<TransactionOperation, Error>>;
  readonly orderOverride?: Partial<Order>;
  readonly paidMinor?: bigint;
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
    fulfillmentStatus: "RESERVED", totalAmount: php(2000), createdBy: actorId, createdAt: fixedClock.now(), fulfilledAt: null,
    ...config.orderOverride,
  };
  return {
    claimIdempotency: () => {
      if (config.nonError !== undefined) return Promise.reject(config.nonError);
      if (config.salesError) return Promise.reject(config.salesError);
      return Promise.resolve({ kind: "CLAIMED", recordId: "claim-1" });
    },
    completeIdempotency: () => Promise.resolve(),
    createOrder: () => Promise.resolve(),
    createOrderItems: () => Promise.resolve(),
    createPayments: () => Promise.resolve(),
    lockOrderForWholesale: () => Promise.resolve(order),
    listOrderPayments: () => Promise.resolve(config.paidMinor ? [{ method: "CASH", amount: php(config.paidMinor), externalReference: null }] : []),
    markWholesaleFulfilled: unused, markWholesaleCancelled: unused,
    appendOutboxEvent: () => Promise.resolve(),
  };
}

function createFaultCatalogFactory(config: FaultConfig): CatalogCommerceReaderFactory {
  return {
    forTransaction: () => ({
      resolveProduct: () => {
        if (config.catalogError) return Promise.reject(config.catalogError);
        return Promise.resolve({
          targetType: "PRODUCT", productId, businessId, name: "Product", sku: "SKU-1",
          currentCost: php(500), currentRetailPrice: php(1000), currentTechnicianPrice: php(900),
        });
      },
      resolveBundle: () => Promise.resolve(null),
      resolvePrice: unused,
    }),
  };
}

function createFaultWriterFactory(config: FaultConfig): WholesaleInventoryCommerceWriterFactory {
  if (config.writerError) {
    const err = config.writerError;
    return { forTransaction: () => ({ reserveWholesale: () => Promise.reject(err), fulfillWholesaleReservations: unused, releaseWholesaleReservations: unused }) };
  }
  const repo: StockReservationRepository = {
    claimIdempotency: unused, completeIdempotency: unused, appendStockMovement: unused,
    findReservationBySource: unused, lockReservation: unused, updateReservationStatus: unused, appendOutboxEvent: unused,
    lockReservationsBySource: () => Promise.resolve([]),
    lockOrCreatePosition: () => Promise.resolve({ id: positionId, state: { businessId, locationId, productId, onHandQuantity: BigInt(10), reservedQuantity: BigInt(0) } }),
    savePosition: () => Promise.resolve(),
    createReservation: (input) => Promise.resolve({
      created: true,
      record: {
        id: asStockReservationId("00000000-0000-4000-8000-000000000899"),
        businessId: input.businessId, locationId: input.locationId, inventoryPositionId: input.inventoryPositionId,
        productId: input.productId, quantity: input.quantity, sourceNamespace: input.sourceNamespace,
        sourceReference: input.sourceReference, sourceLineReference: input.sourceLineReference,
        status: "ACTIVE", consumedStockMovementId: null, actorId: input.actorId,
      },
    }),
  };
  return new TransactionBoundWholesaleInventoryCommerceWriterFactory({ forTransaction: () => repo });
}

function createFaultManager(config: FaultConfig): TransactionManager {
  return {
    withinTransaction: (work) => work(createFaultContext(config)),
    async withinActorTransaction(_a, work) {
      const result = await work(createFaultContext(config));
      if (config.commitError) throw config.commitError;
      return result;
    },
  };
}

async function runCreateFailure(config: FaultConfig): Promise<CreateWholesaleOrderError> {
  const cmd = new CreateWholesaleOrder(
    { getExecutionContext: () => Promise.resolve(managerContext) },
    createFaultManager(config),
    { forTransaction: () => createFaultSalesRepo(config) },
    createFaultCatalogFactory(config),
    createFaultWriterFactory(config),
    fixedClock,
  );
  try {
    await cmd.execute({
      idempotencyKey: "err-create-1", paymentTerms: "COD",
      lines: [{ targetType: "PRODUCT", targetId: productId, quantity: BigInt(1), negotiatedBaseUnitPrice: php(1000) }],
    });
  } catch (error) {
    if (error instanceof CreateWholesaleOrderError) return error;
    throw error;
  }
  throw new Error("Expected CreateWholesaleOrderError");
}

async function runPaymentFailure(config: FaultConfig, amountMinor = 1000): Promise<RecordOrderPaymentError> {
  const cmd = new RecordOrderPayment(
    { getExecutionContext: () => Promise.resolve(managerContext) },
    createFaultManager(config),
    { forTransaction: () => createFaultSalesRepo(config) },
    fixedClock,
  );
  try {
    await cmd.execute({ orderId, idempotencyKey: "err-pay-1", method: "CASH", amount: php(amountMinor) });
  } catch (error) {
    if (error instanceof RecordOrderPaymentError) return error;
    throw error;
  }
  throw new Error("Expected RecordOrderPaymentError");
}

async function runScopeFaultMatrix(scopeCode: TransactionScopeErrorCode) {
  const scopeErr = new TransactionScopeError(scopeCode, `scope ${scopeCode}`);
  const createOuter = await runCreateFailure({ scopeErrorOnOperation: { [CREATE_WHOLESALE_ORDER_OPERATION_NAMESPACE]: scopeErr } });
  const createNested = await runCreateFailure({ scopeErrorOnOperation: { [RESERVE_WHOLESALE_OPERATION_MARKER]: scopeErr } });
  const payOuter = await runPaymentFailure({ scopeErrorOnOperation: { [RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE]: scopeErr } });
  return [
    createOuter.code, createOuter.cause === scopeErr, createOuter.cause instanceof TransactionCommitError,
    createNested.code, createNested.cause === scopeErr,
    payOuter.code, payOuter.cause === scopeErr, payOuter.cause instanceof TransactionCommitError,
  ];
}

const COMMIT_CASES: readonly [TransactionCommitErrorReason, string, CreateWholesaleOrderErrorCode, RecordOrderPaymentErrorCode][] = [
  ["NOT_AUTHORIZED", "42501", "NOT_AUTHORIZED", "NOT_AUTHORIZED"],
  ["INVALID_STATE", "23514", "INVALID_STATE", "INVALID_STATE"],
  ["CONFLICT", "23505", "PERSISTENCE_FAILED", "PERSISTENCE_FAILED"],
  ["PERSISTENCE_FAILED", "57014", "PERSISTENCE_FAILED", "PERSISTENCE_FAILED"],
];
const SCOPE_CODES: readonly TransactionScopeErrorCode[] = ["OVERLAPPING_SCOPE", "STALE_HANDLE", "CLEANUP_FAILED", "INVALID_OPERATION"];
const SALES_REPO_CASES: readonly [SalesRepositoryErrorCode, CreateWholesaleOrderErrorCode, RecordOrderPaymentErrorCode][] = [
  ["IDEMPOTENCY_CONFLICT", "IDEMPOTENCY_CONFLICT", "IDEMPOTENCY_CONFLICT"],
  ["NOT_AUTHORIZED", "NOT_AUTHORIZED", "NOT_AUTHORIZED"],
  ["INVALID_STATE", "INVALID_STATE", "INVALID_STATE"],
  ["PERSISTENCE_FAILED", "PERSISTENCE_FAILED", "PERSISTENCE_FAILED"],
];
const CATALOG_CASES: readonly [CatalogRepositoryErrorCode, CreateWholesaleOrderErrorCode][] = [
  ["NOT_AUTHORIZED", "NOT_AUTHORIZED"], ["INVALID_REFERENCE", "TARGET_NOT_FOUND"],
  ["CONFLICT", "PERSISTENCE_FAILED"], ["INVALID_STATE", "PERSISTENCE_FAILED"], ["PERSISTENCE_FAILED", "PERSISTENCE_FAILED"],
];
const WRITER_CASES: readonly [WholesaleInventoryCommerceWriterErrorCode, CreateWholesaleOrderErrorCode][] = [
  ["NOT_AUTHORIZED", "NOT_AUTHORIZED"], ["INSUFFICIENT_AVAILABLE", "INSUFFICIENT_AVAILABLE"],
  ["VALIDATION_FAILED", "INVALID_STATE"], ["INVALID_STATE", "INVALID_STATE"], ["PERSISTENCE_FAILED", "PERSISTENCE_FAILED"],
];

describe("CreateWholesaleOrder & RecordOrderPayment error classification and cause preservation", () => {
  it("classifies TransactionCommitError reasons and preserves commit cause for both commands", async () => {
    const results = await Promise.all(COMMIT_CASES.map(async ([reason, sqlState, expectedCreate, expectedPay]) => {
      const commitErr = new TransactionCommitError(reason, `commit ${reason}`, { code: sqlState, cause: makePgError(sqlState, reason) });
      const createErr = await runCreateFailure({ commitError: commitErr });
      const payErr = await runPaymentFailure({ commitError: commitErr });
      return {
        actual: [[createErr.code, createErr.cause === commitErr, postgresErrorCode(createErr)], [payErr.code, payErr.cause === commitErr, postgresErrorCode(payErr)]],
        expected: [[expectedCreate, true, sqlState], [expectedPay, true, sqlState]],
      };
    }));
    expect(results.map((r) => r.actual)).toEqual(results.map((r) => r.expected));
  });

  it("maps TransactionScopeError to PERSISTENCE_FAILED and preserves outer and nested scope causes", async () => {
    const results = await Promise.all(SCOPE_CODES.map((scopeCode) => runScopeFaultMatrix(scopeCode)));
    expect(results).toEqual(SCOPE_CODES.map(() => ["PERSISTENCE_FAILED", true, false, "PERSISTENCE_FAILED", true, "PERSISTENCE_FAILED", true, false]));
  });

});

describe("CreateWholesaleOrder & RecordOrderPayment dependency and guard errors", () => {
  it("preserves SalesRepositoryError, CatalogRepositoryError, and WholesaleInventoryCommerceWriterError causes", async () => {
    const salesResults = await Promise.all(SALES_REPO_CASES.map(async ([repoCode, expCreate, expPay]) => {
      const repoErr = new SalesRepositoryError(repoCode, false, { cause: makePgError("42501", repoCode) });
      const [c, p] = await Promise.all([runCreateFailure({ salesError: repoErr }), runPaymentFailure({ salesError: repoErr })]);
      return { actual: [[c.code, c.cause === repoErr], [p.code, p.cause === repoErr]], expected: [[expCreate, true], [expPay, true]] };
    }));
    const catResults = await Promise.all(CATALOG_CASES.map(async ([catCode, expected]) => {
      const catErr = new CatalogRepositoryError(catCode);
      const failure = await runCreateFailure({ catalogError: catErr });
      return { actual: [failure.code, failure.cause === catErr], expected: [expected, true] };
    }));
    const writerResults = await Promise.all(WRITER_CASES.map(async ([wCode, expected]) => {
      const wErr = new WholesaleInventoryCommerceWriterError(wCode, false, { cause: new Error(wCode) });
      const failure = await runCreateFailure({ writerError: wErr });
      return { actual: [failure.code, failure.cause === wErr], expected: [expected, true] };
    }));
    expect([salesResults.map((r) => r.actual), catResults.map((r) => r.actual), writerResults.map((r) => r.actual)]).toEqual([
      salesResults.map((r) => r.expected), catResults.map((r) => r.expected), writerResults.map((r) => r.expected),
    ]);
  });

  it("preserves non-Error causes and payment balance/terms guards", async () => {
    const [nonErrCreate, nonErrPay, overpay, alreadyPaid, payNow] = await Promise.all([
      runCreateFailure({ nonError: "raw-create-boom" }),
      runPaymentFailure({ nonError: "raw-pay-boom" }),
      runPaymentFailure({ paidMinor: BigInt(1500) }, 600),
      runPaymentFailure({ paidMinor: BigInt(2000) }, 100),
      runPaymentFailure({ orderOverride: { paymentTerms: "PAY_NOW" } }, 100),
    ]);
    expect([nonErrCreate.code, nonErrCreate.cause, nonErrPay.code, nonErrPay.cause, overpay.code, alreadyPaid.code, payNow.code]).toEqual([
      "PERSISTENCE_FAILED", "raw-create-boom", "PERSISTENCE_FAILED", "raw-pay-boom",
      "OVERPAYMENT_NOT_SUPPORTED", "INVALID_PAYMENT_AMOUNT", "INVALID_PAYMENT_TERMS",
    ]);
  });
});
