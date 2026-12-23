import { randomUUID } from "node:crypto";

import { Capability, hasCapability } from "../../../organization";
import {
  WholesaleInventoryCommerceWriterError,
  WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
  type WholesaleInventoryCommerceWriterErrorCode,
  type WholesaleInventoryCommerceWriterFactory,
} from "../../../inventory";
import { systemClock, type Clock } from "../../../../shared/primitives/clock";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import {
  TransactionCommitError, type TransactionCommitErrorReason,
  type TransactionContext, type TransactionManager,
} from "../../../../shared/primitives/transaction";
import { Money } from "../../../../shared/primitives/money";
import { asOrderId, type OrderId } from "../../domain/identifiers";
import {
  derivePaymentState,
  SalesDomainError,
  type Order,
  type PaymentRecord,
  type PaymentStatus,
  type PaymentTerms,
} from "../../domain/entities";
import {
  SalesRepositoryError,
  type SalesIdempotencyRecord,
  type SalesRepositoryErrorCode,
  type SalesRepositoryFactory,
} from "../ports/sales-repository";
import type { SalesExecutionContextProvider } from "../ports/sales-context";

export const FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE = "sales.fulfill-wholesale-order" as const;
export const CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE = "sales.cancel-wholesale-order" as const;
export const WHOLESALE_ORDER_FULFILLED_EVENT_TYPE = "sales.wholesale_order_fulfilled.v1" as const;
export const WHOLESALE_ORDER_CANCELLED_EVENT_TYPE = "sales.wholesale_order_cancelled.v1" as const;
const WHOLESALE_ORDER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface WholesaleOrderLifecycleCommand {
  readonly orderId: OrderId;
  readonly idempotencyKey: string;
}

export interface FulfillWholesaleOrderCommand extends WholesaleOrderLifecycleCommand {}
export interface CancelWholesaleOrderCommand extends WholesaleOrderLifecycleCommand {}

export interface FulfillWholesaleOrderResult {
  readonly orderId: OrderId;
  readonly channel: "WHOLESALE";
  readonly fulfillmentStatus: "FULFILLED";
  readonly paymentTerms: PaymentTerms;
  readonly totalAmount: Money;
  readonly paidAmount: Money;
  readonly outstandingAmount: Money;
  readonly paymentStatus: PaymentStatus;
  readonly fulfilledAt: Date;
}

export interface CancelWholesaleOrderResult {
  readonly orderId: OrderId;
  readonly channel: "WHOLESALE";
  readonly fulfillmentStatus: "CANCELLED";
  readonly paymentTerms: PaymentTerms;
  readonly totalAmount: Money;
  readonly paidAmount: Money;
  readonly outstandingAmount: Money;
  readonly paymentStatus: PaymentStatus;
  readonly cancelledAt: Date;
}

export type WholesaleOrderLifecycleErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "ORDER_NOT_FOUND"
  | "INVALID_FULFILLMENT_STATE"
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_STATE"
  | "PERSISTENCE_FAILED";

export class WholesaleOrderLifecycleError extends Error {
  constructor(readonly code: WholesaleOrderLifecycleErrorCode, options?: { readonly cause?: unknown }) {
    super(`Wholesale order lifecycle failed: ${code}`, options);
    this.name = "WholesaleOrderLifecycleError";
  }
}

export class FulfillWholesaleOrderError extends WholesaleOrderLifecycleError {
  constructor(code: WholesaleOrderLifecycleErrorCode, options?: { readonly cause?: unknown }) {
    super(code, options);
    this.name = "FulfillWholesaleOrderError";
  }
}

export class CancelWholesaleOrderError extends WholesaleOrderLifecycleError {
  constructor(code: WholesaleOrderLifecycleErrorCode, options?: { readonly cause?: unknown }) {
    super(code, options);
    this.name = "CancelWholesaleOrderError";
  }
}

const COMMIT_ERROR_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED", INVALID_STATE: "INVALID_STATE",
  CONFLICT: "PERSISTENCE_FAILED", PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<TransactionCommitErrorReason, WholesaleOrderLifecycleErrorCode>;

const SALES_REPOSITORY_ERROR_MAP = {
  IDEMPOTENCY_CONFLICT: "IDEMPOTENCY_CONFLICT", NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INVALID_STATE: "INVALID_FULFILLMENT_STATE", PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<SalesRepositoryErrorCode, WholesaleOrderLifecycleErrorCode>;

const WRITER_ERROR_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED", INSUFFICIENT_AVAILABLE: "INVALID_FULFILLMENT_STATE",
  INVALID_STATE: "INVALID_FULFILLMENT_STATE", VALIDATION_FAILED: "PERSISTENCE_FAILED",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<WholesaleInventoryCommerceWriterErrorCode, WholesaleOrderLifecycleErrorCode>;

interface WholesaleLifecycleDependencies {
  readonly contexts: SalesExecutionContextProvider;
  readonly transactions: TransactionManager;
  readonly salesRepositories: SalesRepositoryFactory;
  readonly inventoryWriters: WholesaleInventoryCommerceWriterFactory;
  readonly clock: Clock;
}

type WholesaleLifecycleMode = "FULFILL" | "CANCEL";

interface WholesaleLifecycleOutcome {
  readonly kind: "FULFILL_WHOLESALE_ORDER" | "CANCEL_WHOLESALE_ORDER";
  readonly orderId: string;
  readonly channel: "WHOLESALE";
  readonly fulfillmentStatus: "FULFILLED" | "CANCELLED";
  readonly paymentTerms: PaymentTerms;
  readonly totalAmount: ReturnType<Money["toSnapshot"]>;
  readonly paidAmount: ReturnType<Money["toSnapshot"]>;
  readonly outstandingAmount: ReturnType<Money["toSnapshot"]>;
  readonly paymentStatus: PaymentStatus;
  readonly transitionedAt: string;
}

interface WholesaleLifecycleResult {
  readonly orderId: OrderId;
  readonly channel: "WHOLESALE";
  readonly fulfillmentStatus: "FULFILLED" | "CANCELLED";
  readonly paymentTerms: PaymentTerms;
  readonly totalAmount: Money;
  readonly paidAmount: Money;
  readonly outstandingAmount: Money;
  readonly paymentStatus: PaymentStatus;
  readonly transitionedAt: Date;
}

export class FulfillWholesaleOrder {
  private readonly dependencies: WholesaleLifecycleDependencies;

  constructor(
    contexts: SalesExecutionContextProvider,
    transactions: TransactionManager,
    salesRepositories: SalesRepositoryFactory,
    inventoryWriters: WholesaleInventoryCommerceWriterFactory,
    clock: Clock = systemClock,
  ) {
    this.dependencies = { contexts, transactions, salesRepositories, inventoryWriters, clock };
  }

  async execute(command: FulfillWholesaleOrderCommand): Promise<FulfillWholesaleOrderResult> {
    try {
      const result = await executeWholesaleLifecycle("FULFILL", command, this.dependencies);
      if (result.fulfillmentStatus !== "FULFILLED") throw new WholesaleOrderLifecycleError("INVALID_STATE");
      const { transitionedAt, ...base } = result;
      return { ...base, fulfillmentStatus: result.fulfillmentStatus, fulfilledAt: transitionedAt };
    } catch (error) {
      throw asFulfillError(error instanceof Error ? error : new WholesaleOrderLifecycleError("PERSISTENCE_FAILED", { cause: error }));
    }
  }
}

export class CancelWholesaleOrder {
  private readonly dependencies: WholesaleLifecycleDependencies;

  constructor(
    contexts: SalesExecutionContextProvider,
    transactions: TransactionManager,
    salesRepositories: SalesRepositoryFactory,
    inventoryWriters: WholesaleInventoryCommerceWriterFactory,
    clock: Clock = systemClock,
  ) {
    this.dependencies = { contexts, transactions, salesRepositories, inventoryWriters, clock };
  }

  async execute(command: CancelWholesaleOrderCommand): Promise<CancelWholesaleOrderResult> {
    try {
      const result = await executeWholesaleLifecycle("CANCEL", command, this.dependencies);
      if (result.fulfillmentStatus !== "CANCELLED") throw new WholesaleOrderLifecycleError("INVALID_STATE");
      const { transitionedAt, ...base } = result;
      return { ...base, fulfillmentStatus: result.fulfillmentStatus, cancelledAt: transitionedAt };
    } catch (error) {
      throw asCancelError(error instanceof Error ? error : new WholesaleOrderLifecycleError("PERSISTENCE_FAILED", { cause: error }));
    }
  }
}

async function executeWholesaleLifecycle(
  mode: WholesaleLifecycleMode,
  command: WholesaleOrderLifecycleCommand,
  dependencies: WholesaleLifecycleDependencies,
): Promise<WholesaleLifecycleResult> {
  const context = await dependencies.contexts.getExecutionContext();
  if (!context) throw new WholesaleOrderLifecycleError("UNAUTHENTICATED");
  if (!hasCapability(context.role, Capability.MANAGE_WHOLESALE)) {
    throw new WholesaleOrderLifecycleError("NOT_AUTHORIZED");
  }

  const normalized = normalizeCommand(command);
  const operationNamespace = mode === "FULFILL"
    ? FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE
    : CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE;
  const requestFingerprint = JSON.stringify({
    operationNamespace,
    businessId: context.businessId,
    locationId: context.locationId,
    orderId: normalized.orderId,
  });

  try {
    return await dependencies.transactions.withinActorTransaction(context.actorId, (transaction) =>
      transaction.withOperationScope(operationNamespace, (scopedTransaction) =>
        executeInTransaction(
          mode,
          scopedTransaction,
          context,
          normalized,
          operationNamespace,
          requestFingerprint,
          dependencies,
        ),
      ),
    );
  } catch (error) {
    if (!(error instanceof Error)) throw new WholesaleOrderLifecycleError("PERSISTENCE_FAILED", { cause: error });
    throw mapLifecycleFailure(error);
  }
}

async function executeInTransaction(
  mode: WholesaleLifecycleMode,
  scopedTransaction: TransactionContext,
  context: ExecutionContext,
  command: WholesaleOrderLifecycleCommand,
  operationNamespace: string,
  requestFingerprint: string,
  dependencies: WholesaleLifecycleDependencies,
): Promise<WholesaleLifecycleResult> {
  const sales = dependencies.salesRepositories.forTransaction(scopedTransaction);
  const claim = await sales.claimIdempotency({
    businessId: context.businessId, operationNamespace, idempotencyKey: command.idempotencyKey,
    requestFingerprint, actorId: context.actorId,
  });
  if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint, mode);

  const order = await sales.lockOrderForWholesale(context.businessId, context.locationId, command.orderId);
  if (!order) throw new WholesaleOrderLifecycleError("ORDER_NOT_FOUND");
  if (order.channel !== "WHOLESALE" || order.fulfillmentStatus !== "RESERVED") {
    throw new WholesaleOrderLifecycleError("INVALID_FULFILLMENT_STATE");
  }

  const paymentState = deriveOrderPaymentState(order, await sales.listOrderPayments(context.businessId, order.id));
  const transitionedAt = dependencies.clock.now();
  const inventory = dependencies.inventoryWriters.forTransaction(scopedTransaction);
  if (mode === "FULFILL") {
    await inventory.fulfillWholesaleReservations({
      executionContext: context, sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
      sourceReference: order.id, operationNamespace, idempotencyKey: command.idempotencyKey,
    });
    await sales.markWholesaleFulfilled(context.businessId, context.locationId, order.id, transitionedAt);
  } else {
    await inventory.releaseWholesaleReservations({
      executionContext: context, sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE, sourceReference: order.id,
    });
    await sales.markWholesaleCancelled(context.businessId, context.locationId, order.id);
  }

  const outcome = createOutcome(mode, order, paymentState, transitionedAt);
  await sales.appendOutboxEvent({
    id: randomUUID(), businessId: context.businessId, aggregateType: "ORDER", aggregateId: order.id,
    eventType: mode === "FULFILL" ? WHOLESALE_ORDER_FULFILLED_EVENT_TYPE : WHOLESALE_ORDER_CANCELLED_EVENT_TYPE,
    payload: {
      orderId: order.id, businessId: context.businessId, locationId: context.locationId, channel: "WHOLESALE",
      paymentTerms: order.paymentTerms, fulfillmentStatus: outcome.fulfillmentStatus, totalAmount: outcome.totalAmount,
      paidAmount: outcome.paidAmount, outstandingAmount: outcome.outstandingAmount,
      paymentStatus: outcome.paymentStatus, transitionedAt: outcome.transitionedAt,
    },
    actorId: context.actorId, operationNamespace, idempotencyKey: command.idempotencyKey,
  });
  await sales.completeIdempotency(claim.recordId, outcome);
  return mapOutcome(outcome);
}

function normalizeCommand(command: WholesaleOrderLifecycleCommand): WholesaleOrderLifecycleCommand {
  const candidate = command as WholesaleOrderLifecycleCommand | null | undefined;
  const orderId = typeof candidate?.orderId === "string" ? candidate.orderId.trim() : "";
  const idempotencyKey = typeof candidate?.idempotencyKey === "string" ? candidate.idempotencyKey.trim() : "";
  if (!WHOLESALE_ORDER_ID_PATTERN.test(orderId) || idempotencyKey.length === 0) {
    throw new WholesaleOrderLifecycleError("INVALID_STATE");
  }
  return { orderId: asOrderId(orderId), idempotencyKey };
}

function deriveOrderPaymentState(order: Order, payments: readonly PaymentRecord[]): ReturnType<typeof derivePaymentState> {
  try {
    return derivePaymentState(order.totalAmount, payments);
  } catch (error) {
    if (error instanceof SalesDomainError) throw new WholesaleOrderLifecycleError("INVALID_STATE");
    throw error;
  }
}

function createOutcome(
  mode: WholesaleLifecycleMode,
  order: Order,
  paymentState: ReturnType<typeof derivePaymentState>,
  transitionedAt: Date,
): WholesaleLifecycleOutcome {
  return {
    kind: mode === "FULFILL" ? "FULFILL_WHOLESALE_ORDER" : "CANCEL_WHOLESALE_ORDER",
    orderId: order.id,
    channel: "WHOLESALE",
    fulfillmentStatus: mode === "FULFILL" ? "FULFILLED" : "CANCELLED",
    paymentTerms: order.paymentTerms,
    totalAmount: order.totalAmount.toSnapshot(),
    paidAmount: paymentState.paidAmount.toSnapshot(),
    outstandingAmount: paymentState.outstandingAmount.toSnapshot(),
    paymentStatus: paymentState.paymentStatus,
    transitionedAt: transitionedAt.toISOString(),
  };
}

function decodeOutcome(
  record: SalesIdempotencyRecord,
  requestFingerprint: string,
  mode: WholesaleLifecycleMode,
): WholesaleLifecycleResult {
  if (record.requestFingerprint !== requestFingerprint) {
    throw new WholesaleOrderLifecycleError("IDEMPOTENCY_CONFLICT");
  }
  if (!isOutcome(record.outcome, mode)) throw new WholesaleOrderLifecycleError("INVALID_STATE");
    return mapOutcome(record.outcome);
}

function isOutcome(value: unknown, mode: WholesaleLifecycleMode): value is WholesaleLifecycleOutcome {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<WholesaleLifecycleOutcome>;
  return candidate.kind === (mode === "FULFILL" ? "FULFILL_WHOLESALE_ORDER" : "CANCEL_WHOLESALE_ORDER")
    && candidate.channel === "WHOLESALE"
    && candidate.fulfillmentStatus === (mode === "FULFILL" ? "FULFILLED" : "CANCELLED")
    && (candidate.paymentTerms === "PAY_NOW" || candidate.paymentTerms === "COD" || candidate.paymentTerms === "CREDIT_AR")
    && (candidate.paymentStatus === "UNPAID" || candidate.paymentStatus === "PARTIALLY_PAID" || candidate.paymentStatus === "PAID")
    && typeof candidate.orderId === "string"
    && typeof candidate.transitionedAt === "string";
}

function mapOutcome(outcome: WholesaleLifecycleOutcome): WholesaleLifecycleResult {
  try {
    const transitionedAt = new Date(outcome.transitionedAt);
    if (Number.isNaN(transitionedAt.valueOf())) throw new TypeError("invalid date");
    return {
      orderId: asOrderId(outcome.orderId),
      channel: outcome.channel,
      fulfillmentStatus: outcome.fulfillmentStatus,
      paymentTerms: outcome.paymentTerms,
      totalAmount: Money.fromSnapshot(outcome.totalAmount),
      paidAmount: Money.fromSnapshot(outcome.paidAmount),
      outstandingAmount: Money.fromSnapshot(outcome.outstandingAmount),
      paymentStatus: outcome.paymentStatus,
      transitionedAt,
    };
  } catch {
    throw new WholesaleOrderLifecycleError("INVALID_STATE");
  }
}

function resolveLifecycleErrorCode(error: Error): WholesaleOrderLifecycleErrorCode {
  if (error instanceof TransactionCommitError) return COMMIT_ERROR_MAP[error.reason];
  if (error instanceof SalesRepositoryError) return SALES_REPOSITORY_ERROR_MAP[error.code];
  if (error instanceof WholesaleInventoryCommerceWriterError) return WRITER_ERROR_MAP[error.code];
  return "PERSISTENCE_FAILED";
}

function mapLifecycleFailure(error: Error): WholesaleOrderLifecycleError {
  if (error instanceof WholesaleOrderLifecycleError) return error;
  return new WholesaleOrderLifecycleError(resolveLifecycleErrorCode(error), { cause: error });
}

function asFulfillError(error: Error): FulfillWholesaleOrderError {
  if (error instanceof FulfillWholesaleOrderError) return error;
  if (error instanceof WholesaleOrderLifecycleError) {
    return new FulfillWholesaleOrderError(error.code, error.cause === undefined ? undefined : { cause: error.cause });
  }
  return new FulfillWholesaleOrderError("PERSISTENCE_FAILED", { cause: error });
}

function asCancelError(error: Error): CancelWholesaleOrderError {
  if (error instanceof CancelWholesaleOrderError) return error;
  if (error instanceof WholesaleOrderLifecycleError) {
    return new CancelWholesaleOrderError(error.code, error.cause === undefined ? undefined : { cause: error.cause });
  }
  return new CancelWholesaleOrderError("PERSISTENCE_FAILED", { cause: error });
}
