import { randomUUID } from "node:crypto";

import { Capability, hasCapability } from "../../../organization";
import {
  WholesaleInventoryCommerceWriterError,
  WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
  type WholesaleInventoryCommerceWriterFactory,
} from "../../../inventory";
import type { Clock } from "../../../../shared/primitives/clock";
import { systemClock } from "../../../../shared/primitives/clock";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { TransactionContext, TransactionManager } from "../../../../shared/primitives/transaction";
import { isPostgresError } from "../../../../shared/infrastructure/database/postgres-error";
import { Money } from "../../../../shared/primitives/money";
import type { OrderId } from "../../domain/identifiers";
import { asOrderId } from "../../domain/identifiers";
import {
  derivePaymentState,
  SalesDomainError,
  type FulfillmentStatus,
  type Order,
  type PaymentRecord,
  type PaymentStatus,
  type PaymentTerms,
} from "../../domain/entities";
import {
  SalesRepositoryError,
  type SalesIdempotencyRecord,
  type SalesRepository,
  type SalesRepositoryFactory,
} from "../ports/sales-repository";
import type { SalesExecutionContextProvider } from "../ports/sales-context";

export const FULFILL_WHOLESALE_ORDER_OPERATION_NAMESPACE = "sales.fulfill-wholesale-order" as const;
export const CANCEL_WHOLESALE_ORDER_OPERATION_NAMESPACE = "sales.cancel-wholesale-order" as const;
export const WHOLESALE_ORDER_FULFILLED_EVENT_TYPE = "sales.wholesale_order_fulfilled.v1" as const;
export const WHOLESALE_ORDER_CANCELLED_EVENT_TYPE = "sales.wholesale_order_cancelled.v1" as const;

const INTERNAL_OPERATION_SETTING = "request.sales_internal_operation";
const WHOLESALE_ORDER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  constructor(readonly code: WholesaleOrderLifecycleErrorCode) {
    super(`Wholesale order lifecycle failed: ${code}`);
    this.name = "WholesaleOrderLifecycleError";
  }
}

export class FulfillWholesaleOrderError extends WholesaleOrderLifecycleError {
  constructor(code: WholesaleOrderLifecycleErrorCode) {
    super(code);
    this.name = "FulfillWholesaleOrderError";
  }
}

export class CancelWholesaleOrderError extends WholesaleOrderLifecycleError {
  constructor(code: WholesaleOrderLifecycleErrorCode) {
    super(code);
    this.name = "CancelWholesaleOrderError";
  }
}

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
      return {
        orderId: result.orderId,
        channel: result.channel,
        fulfillmentStatus: result.fulfillmentStatus,
        paymentTerms: result.paymentTerms,
        totalAmount: result.totalAmount,
        paidAmount: result.paidAmount,
        outstandingAmount: result.outstandingAmount,
        paymentStatus: result.paymentStatus,
        fulfilledAt: result.transitionedAt,
      };
    } catch (error) {
      throw asFulfillError(error);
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
      return {
        orderId: result.orderId,
        channel: result.channel,
        fulfillmentStatus: result.fulfillmentStatus,
        paymentTerms: result.paymentTerms,
        totalAmount: result.totalAmount,
        paidAmount: result.paidAmount,
        outstandingAmount: result.outstandingAmount,
        paymentStatus: result.paymentStatus,
        cancelledAt: result.transitionedAt,
      };
    } catch (error) {
      throw asCancelError(error);
    }
  }
}

async function executeWholesaleLifecycle(
  mode: WholesaleLifecycleMode,
  command: WholesaleOrderLifecycleCommand,
  dependencies: WholesaleLifecycleDependencies,
): Promise<WholesaleLifecycleResult> {
  try {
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

    return await dependencies.transactions.withinActorTransaction(context.actorId, async (transaction) => {
      return executeInTransaction(
        mode,
        transaction,
        context,
        normalized,
        operationNamespace,
        requestFingerprint,
        dependencies,
      );
    });
  } catch (error) {
    if (error instanceof WholesaleOrderLifecycleError) throw error;
    throw mapLifecycleFailure(error);
  }
}

async function executeInTransaction(
  mode: WholesaleLifecycleMode,
  transaction: TransactionContext,
  context: ExecutionContext,
  command: WholesaleOrderLifecycleCommand,
  operationNamespace: string,
  requestFingerprint: string,
  dependencies: WholesaleLifecycleDependencies,
): Promise<WholesaleLifecycleResult> {
  const previousMarker = await readOperationMarker(transaction);
  let markerSet = false;
  let transactionAborted = false;
  try {
    await transaction.query("select set_config($1, $2, true)", [INTERNAL_OPERATION_SETTING, operationNamespace]);
    markerSet = true;

    const sales = dependencies.salesRepositories.forTransaction(transaction);
    const claim = await sales.claimIdempotency({
      businessId: context.businessId,
      operationNamespace,
      idempotencyKey: command.idempotencyKey,
      requestFingerprint,
      actorId: context.actorId,
    });
    if (claim.kind === "COMMITTED") {
      return decodeOutcome(claim.record, requestFingerprint, mode);
    }

    const order = await sales.lockOrderForWholesale(context.businessId, context.locationId, command.orderId);
    if (!order) throw new WholesaleOrderLifecycleError("ORDER_NOT_FOUND");
    if (order.channel !== "WHOLESALE" || order.fulfillmentStatus !== "RESERVED") {
      throw new WholesaleOrderLifecycleError("INVALID_FULFILLMENT_STATE");
    }

    const paymentState = deriveOrderPaymentState(order, await sales.listOrderPayments(context.businessId, order.id));
    const transitionedAt = dependencies.clock.now();
    const inventory = dependencies.inventoryWriters.forTransaction(transaction);
    if (mode === "FULFILL") {
      await inventory.fulfillWholesaleReservations({
        executionContext: context,
        sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
        sourceReference: order.id,
        operationNamespace,
        idempotencyKey: command.idempotencyKey,
      });
      await sales.markWholesaleFulfilled(context.businessId, context.locationId, order.id, transitionedAt);
    } else {
      await inventory.releaseWholesaleReservations({
        executionContext: context,
        sourceNamespace: WHOLESALE_RESERVATION_SOURCE_NAMESPACE,
        sourceReference: order.id,
      });
      await sales.markWholesaleCancelled(context.businessId, context.locationId, order.id);
    }

    const outcome = createOutcome(mode, order, paymentState, transitionedAt);
    await sales.appendOutboxEvent({
      id: randomUUID(),
      businessId: context.businessId,
      aggregateType: "ORDER",
      aggregateId: order.id,
      eventType: mode === "FULFILL" ? WHOLESALE_ORDER_FULFILLED_EVENT_TYPE : WHOLESALE_ORDER_CANCELLED_EVENT_TYPE,
      payload: {
        orderId: order.id,
        businessId: context.businessId,
        locationId: context.locationId,
        channel: "WHOLESALE",
        paymentTerms: order.paymentTerms,
        fulfillmentStatus: outcome.fulfillmentStatus,
        totalAmount: outcome.totalAmount,
        paidAmount: outcome.paidAmount,
        outstandingAmount: outcome.outstandingAmount,
        paymentStatus: outcome.paymentStatus,
        transitionedAt: outcome.transitionedAt,
      },
      actorId: context.actorId,
      operationNamespace,
      idempotencyKey: command.idempotencyKey,
    });
    await sales.completeIdempotency(claim.recordId, outcome);
    return mapOutcome(outcome);
  } catch (error) {
    if (error instanceof SalesRepositoryError) transactionAborted = error.transactionAborted;
    if (error instanceof WholesaleInventoryCommerceWriterError) transactionAborted = error.transactionAborted;
    if (!(error instanceof WholesaleOrderLifecycleError)
      && !(error instanceof SalesRepositoryError)
      && !(error instanceof WholesaleInventoryCommerceWriterError)
      && isPostgresError(error)) {
      // Unknown provider errors may have aborted the transaction; do not
      // issue follow-up SQL against an aborted caller-owned transaction.
      transactionAborted = true;
    }
    throw error;
  } finally {
    if (markerSet && !transactionAborted) {
      await transaction.query("select set_config($1, $2, true)", [INTERNAL_OPERATION_SETTING, previousMarker ?? ""]);
    }
  }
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
    if (Number.isNaN(transitionedAt.valueOf())) throw new Error("invalid date");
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

async function readOperationMarker(transaction: TransactionContext): Promise<string | null> {
  const rows = await transaction.query("select current_setting($1, true) as value", [INTERNAL_OPERATION_SETTING]);
  const value = rows[0]?.value;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mapLifecycleFailure(error: unknown): WholesaleOrderLifecycleError {
  if (error instanceof WholesaleOrderLifecycleError) return error;
  if (error instanceof SalesRepositoryError) {
    if (error.code === "IDEMPOTENCY_CONFLICT") return new WholesaleOrderLifecycleError("IDEMPOTENCY_CONFLICT");
    if (error.code === "NOT_AUTHORIZED") return new WholesaleOrderLifecycleError("NOT_AUTHORIZED");
    if (error.code === "INVALID_STATE") return new WholesaleOrderLifecycleError("INVALID_FULFILLMENT_STATE");
    return new WholesaleOrderLifecycleError("PERSISTENCE_FAILED");
  }
  if (error instanceof WholesaleInventoryCommerceWriterError) {
    if (error.code === "NOT_AUTHORIZED") return new WholesaleOrderLifecycleError("NOT_AUTHORIZED");
    if (error.code === "INVALID_STATE" || error.code === "INSUFFICIENT_AVAILABLE") {
      return new WholesaleOrderLifecycleError("INVALID_FULFILLMENT_STATE");
    }
    return new WholesaleOrderLifecycleError("PERSISTENCE_FAILED");
  }
  return new WholesaleOrderLifecycleError("PERSISTENCE_FAILED");
}

function asFulfillError(error: unknown): FulfillWholesaleOrderError {
  if (error instanceof FulfillWholesaleOrderError) return error;
  if (error instanceof WholesaleOrderLifecycleError) return new FulfillWholesaleOrderError(error.code);
  return new FulfillWholesaleOrderError("PERSISTENCE_FAILED");
}

function asCancelError(error: unknown): CancelWholesaleOrderError {
  if (error instanceof CancelWholesaleOrderError) return error;
  if (error instanceof WholesaleOrderLifecycleError) return new CancelWholesaleOrderError(error.code);
  return new CancelWholesaleOrderError("PERSISTENCE_FAILED");
}
