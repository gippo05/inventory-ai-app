import { randomUUID } from "node:crypto";

import { Capability, hasCapability } from "../../../organization";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import type { Clock } from "../../../../shared/primitives/clock";
import { systemClock } from "../../../../shared/primitives/clock";
import { Money, V1_OPERATING_CURRENCY } from "../../../../shared/primitives/money";
import type { TransactionContext, TransactionManager } from "../../../../shared/primitives/transaction";
import { isPostgresError } from "../../../../shared/infrastructure/database/postgres-error";
import {
  derivePaymentState,
  SalesDomainError,
  type Order,
  type PaymentMethod,
  type PaymentRecord,
  type PaymentStatus,
} from "../../domain/entities";
import { asOrderId, asPaymentId, type OrderId, type PaymentId } from "../../domain/identifiers";
import {
  SalesRepositoryError,
  type SalesIdempotencyRecord,
  type SalesRepositoryFactory,
} from "../ports/sales-repository";
import type { SalesExecutionContextProvider } from "../ports/sales-context";

export const RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE = "sales.record-order-payment" as const;
export const ORDER_PAYMENT_RECORDED_EVENT_TYPE = "sales.order_payment_recorded.v1" as const;

const INTERNAL_OPERATION_SETTING = "request.sales_internal_operation";
const ORDER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RecordOrderPaymentCommand {
  readonly orderId: OrderId;
  readonly idempotencyKey: string;
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly externalReference?: string | null;
}

export interface RecordOrderPaymentResult {
  readonly orderId: OrderId;
  readonly channel: "WHOLESALE";
  readonly fulfillmentStatus: "RESERVED" | "FULFILLED";
  readonly paymentTerms: "COD" | "CREDIT_AR";
  readonly totalAmount: Money;
  readonly paidAmount: Money;
  readonly outstandingAmount: Money;
  readonly paymentStatus: PaymentStatus;
  readonly payment: {
    readonly id: PaymentId;
    readonly method: PaymentMethod;
    readonly amount: Money;
    readonly externalReference: string | null;
    readonly recordedAt: Date;
  };
}

export type RecordOrderPaymentErrorCode =
  | "UNAUTHENTICATED"
  | "NOT_AUTHORIZED"
  | "ORDER_NOT_FOUND"
  | "INVALID_PAYMENT_TERMS"
  | "INVALID_PAYMENT_METHOD"
  | "INVALID_PAYMENT_AMOUNT"
  | "OVERPAYMENT_NOT_SUPPORTED"
  | "INVALID_FULFILLMENT_STATE"
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_STATE"
  | "PERSISTENCE_FAILED";

export class RecordOrderPaymentError extends Error {
  constructor(readonly code: RecordOrderPaymentErrorCode) {
    super(`RecordOrderPayment failed: ${code}`);
    this.name = "RecordOrderPaymentError";
  }
}

interface RecordOrderPaymentOutcome {
  readonly kind: "RECORD_ORDER_PAYMENT";
  readonly orderId: string;
  readonly channel: "WHOLESALE";
  readonly fulfillmentStatus: "RESERVED" | "FULFILLED";
  readonly paymentTerms: "COD" | "CREDIT_AR";
  readonly totalAmount: ReturnType<Money["toSnapshot"]>;
  readonly paidAmount: ReturnType<Money["toSnapshot"]>;
  readonly outstandingAmount: ReturnType<Money["toSnapshot"]>;
  readonly paymentStatus: PaymentStatus;
  readonly payment: {
    readonly id: string;
    readonly method: PaymentMethod;
    readonly amount: ReturnType<Money["toSnapshot"]>;
    readonly externalReference: string | null;
    readonly recordedAt: string;
  };
}

export class RecordOrderPayment {
  constructor(
    private readonly contexts: SalesExecutionContextProvider,
    private readonly transactions: TransactionManager,
    private readonly salesRepositories: SalesRepositoryFactory,
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(command: RecordOrderPaymentCommand): Promise<RecordOrderPaymentResult> {
    const context = await this.contexts.getExecutionContext();
    if (!context) throw new RecordOrderPaymentError("UNAUTHENTICATED");
    if (!hasCapability(context.role, Capability.MANAGE_WHOLESALE)) {
      throw new RecordOrderPaymentError("NOT_AUTHORIZED");
    }

    const normalized = normalizeCommand(command);
    validateCommand(normalized);
    const requestFingerprint = canonicalFingerprint(normalized, context);

    try {
      return await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        this.executeInTransaction(transaction, context, normalized, requestFingerprint));
    } catch (error) {
      if (error instanceof RecordOrderPaymentError) throw error;
      if (error instanceof SalesRepositoryError) throw mapRepositoryError(error);
      throw new RecordOrderPaymentError("PERSISTENCE_FAILED");
    }
  }

  private async executeInTransaction(
    transaction: TransactionContext,
    context: ExecutionContext,
    command: RecordOrderPaymentCommand,
    requestFingerprint: string,
  ): Promise<RecordOrderPaymentResult> {
    const previousMarker = await readOperationMarker(transaction);
    let markerSet = false;
    let transactionAborted = false;
    try {
      await transaction.query("select set_config($1, $2, true)", [
        INTERNAL_OPERATION_SETTING,
        RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE,
      ]);
      markerSet = true;

      const sales = this.salesRepositories.forTransaction(transaction);
      const claim = await sales.claimIdempotency({
        businessId: context.businessId,
        operationNamespace: RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE,
        idempotencyKey: command.idempotencyKey,
        requestFingerprint,
        actorId: context.actorId,
      });
      if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint);

      // This row lock serializes all payment collections for the selected
      // Order before the current outstanding balance is read.
      const order = await sales.lockOrderForWholesale(context.businessId, context.locationId, command.orderId);
      if (!order) throw new RecordOrderPaymentError("ORDER_NOT_FOUND");
      assertEligibleOrder(order);

      const existingPayments = await sales.listOrderPayments(context.businessId, order.id);
      let currentState: ReturnType<typeof derivePaymentState>;
      try {
        currentState = derivePaymentState(order.totalAmount, existingPayments);
      } catch (error) {
        if (error instanceof SalesDomainError) throw new RecordOrderPaymentError("INVALID_STATE");
        throw error;
      }
      if (currentState.outstandingAmount.isZero()) {
        throw new RecordOrderPaymentError("INVALID_PAYMENT_AMOUNT");
      }
      if (command.amount.compare(currentState.outstandingAmount) > 0) {
        throw new RecordOrderPaymentError("OVERPAYMENT_NOT_SUPPORTED");
      }

      const recordedAt = this.clock.now();
      const paymentId = asPaymentId(randomUUID());
      const payment: PaymentRecord = {
        method: command.method,
        amount: command.amount,
        externalReference: command.externalReference ?? null,
      };
      const nextState = derivePaymentState(order.totalAmount, [...existingPayments, payment]);
      await sales.createPayments([{
        id: paymentId,
        businessId: context.businessId,
        orderId: order.id,
        method: command.method,
        amount: command.amount,
        externalReference: command.externalReference ?? null,
        recordedBy: context.actorId,
        recordedAt,
      }]);

      const outcome = createOutcome(order, nextState, paymentId, recordedAt, command);
      await sales.appendOutboxEvent({
        id: randomUUID(),
        businessId: context.businessId,
        aggregateType: "ORDER",
        aggregateId: order.id,
        eventType: ORDER_PAYMENT_RECORDED_EVENT_TYPE,
        payload: {
          orderId: order.id,
          businessId: context.businessId,
          locationId: context.locationId,
          channel: "WHOLESALE",
          fulfillmentStatus: order.fulfillmentStatus,
          paymentTerms: order.paymentTerms,
          payment: {
            id: paymentId,
            method: command.method,
            amount: command.amount.toSnapshot(),
            externalReference: command.externalReference ?? null,
            recordedAt: recordedAt.toISOString(),
          },
          totalAmount: order.totalAmount.toSnapshot(),
          paidAmount: nextState.paidAmount.toSnapshot(),
          outstandingAmount: nextState.outstandingAmount.toSnapshot(),
          paymentStatus: nextState.paymentStatus,
        },
        actorId: context.actorId,
        operationNamespace: RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE,
        idempotencyKey: command.idempotencyKey,
      });
      await sales.completeIdempotency(claim.recordId, outcome);
      return mapOutcome(outcome);
    } catch (error) {
      if (error instanceof SalesRepositoryError) transactionAborted = error.transactionAborted;
      else transactionAborted = isPostgresError(error);
      throw error;
    } finally {
      if (markerSet && !transactionAborted) {
        await transaction.query("select set_config($1, $2, true)", [
          INTERNAL_OPERATION_SETTING,
          previousMarker ?? "",
        ]);
      }
    }
  }
}

function normalizeCommand(command: RecordOrderPaymentCommand): RecordOrderPaymentCommand {
  const candidate = command as RecordOrderPaymentCommand | null | undefined;
  const orderId = typeof candidate?.orderId === "string" ? candidate.orderId.trim() : "";
  const idempotencyKey = typeof candidate?.idempotencyKey === "string" ? candidate.idempotencyKey.trim() : "";
  const externalReference = typeof candidate?.externalReference === "string"
    ? candidate.externalReference.trim() || null
    : candidate?.externalReference ?? null;
  return {
    orderId: orderId as OrderId,
    idempotencyKey,
    method: candidate?.method as PaymentMethod,
    amount: candidate?.amount as Money,
    externalReference,
  };
}

function validateCommand(command: RecordOrderPaymentCommand): void {
  if (!ORDER_ID_PATTERN.test(command.orderId) || command.idempotencyKey.length === 0 || command.idempotencyKey.length > 200) {
    throw new RecordOrderPaymentError("INVALID_STATE");
  }
  if (!isPaymentMethod(command.method)) throw new RecordOrderPaymentError("INVALID_PAYMENT_METHOD");
  if (!(command.amount instanceof Money) || command.amount.currency !== V1_OPERATING_CURRENCY) {
    throw new RecordOrderPaymentError("INVALID_PAYMENT_AMOUNT");
  }
  if (command.amount.isNegative() || command.amount.isZero()) {
    throw new RecordOrderPaymentError("INVALID_PAYMENT_AMOUNT");
  }
  if (command.externalReference !== null && command.externalReference !== undefined
    && command.externalReference.length > 200) {
    throw new RecordOrderPaymentError("INVALID_STATE");
  }
}

function canonicalFingerprint(command: RecordOrderPaymentCommand, context: ExecutionContext): string {
  return JSON.stringify({
    operationNamespace: RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE,
    businessId: context.businessId,
    locationId: context.locationId,
    orderId: command.orderId,
    method: command.method,
    amount: command.amount.toSnapshot(),
    externalReference: command.externalReference ?? null,
  });
}

function assertEligibleOrder(order: Order): asserts order is Order & {
  readonly channel: "WHOLESALE";
  readonly paymentTerms: "COD" | "CREDIT_AR";
  readonly fulfillmentStatus: "RESERVED" | "FULFILLED";
} {
  if (order.channel !== "WHOLESALE") throw new RecordOrderPaymentError("INVALID_STATE");
  if (order.paymentTerms === "PAY_NOW") throw new RecordOrderPaymentError("INVALID_PAYMENT_TERMS");
  if (order.paymentTerms !== "COD" && order.paymentTerms !== "CREDIT_AR") {
    throw new RecordOrderPaymentError("INVALID_PAYMENT_TERMS");
  }
  if (order.fulfillmentStatus !== "RESERVED" && order.fulfillmentStatus !== "FULFILLED") {
    throw new RecordOrderPaymentError("INVALID_FULFILLMENT_STATE");
  }
}

function createOutcome(
  order: Order & {
    readonly channel: "WHOLESALE";
    readonly paymentTerms: "COD" | "CREDIT_AR";
    readonly fulfillmentStatus: "RESERVED" | "FULFILLED";
  },
  paymentState: ReturnType<typeof derivePaymentState>,
  paymentId: PaymentId,
  recordedAt: Date,
  command: RecordOrderPaymentCommand,
): RecordOrderPaymentOutcome {
  return {
    kind: "RECORD_ORDER_PAYMENT",
    orderId: order.id,
    channel: "WHOLESALE",
    fulfillmentStatus: order.fulfillmentStatus,
    paymentTerms: order.paymentTerms,
    totalAmount: order.totalAmount.toSnapshot(),
    paidAmount: paymentState.paidAmount.toSnapshot(),
    outstandingAmount: paymentState.outstandingAmount.toSnapshot(),
    paymentStatus: paymentState.paymentStatus,
    payment: {
      id: paymentId,
      method: command.method,
      amount: command.amount.toSnapshot(),
      externalReference: command.externalReference ?? null,
      recordedAt: recordedAt.toISOString(),
    },
  };
}

function decodeOutcome(record: SalesIdempotencyRecord, requestFingerprint: string): RecordOrderPaymentResult {
  if (record.requestFingerprint !== requestFingerprint) {
    throw new RecordOrderPaymentError("IDEMPOTENCY_CONFLICT");
  }
  if (!isOutcome(record.outcome)) throw new RecordOrderPaymentError("INVALID_STATE");
  return mapOutcome(record.outcome);
}

function isOutcome(value: unknown): value is RecordOrderPaymentOutcome {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<RecordOrderPaymentOutcome>;
  return candidate.kind === "RECORD_ORDER_PAYMENT"
    && candidate.channel === "WHOLESALE"
    && (candidate.fulfillmentStatus === "RESERVED" || candidate.fulfillmentStatus === "FULFILLED")
    && (candidate.paymentTerms === "COD" || candidate.paymentTerms === "CREDIT_AR")
    && (candidate.paymentStatus === "UNPAID" || candidate.paymentStatus === "PARTIALLY_PAID" || candidate.paymentStatus === "PAID")
    && typeof candidate.orderId === "string"
    && Boolean(candidate.payment)
    && typeof candidate.payment?.id === "string"
    && isPaymentMethod(candidate.payment?.method)
    && typeof candidate.payment?.recordedAt === "string";
}

function mapOutcome(outcome: RecordOrderPaymentOutcome): RecordOrderPaymentResult {
  try {
    const recordedAt = new Date(outcome.payment.recordedAt);
    if (Number.isNaN(recordedAt.valueOf())) throw new Error("invalid payment date");
    return {
      orderId: asOrderId(outcome.orderId),
      channel: outcome.channel,
      fulfillmentStatus: outcome.fulfillmentStatus,
      paymentTerms: outcome.paymentTerms,
      totalAmount: Money.fromSnapshot(outcome.totalAmount),
      paidAmount: Money.fromSnapshot(outcome.paidAmount),
      outstandingAmount: Money.fromSnapshot(outcome.outstandingAmount),
      paymentStatus: outcome.paymentStatus,
      payment: {
        id: asPaymentId(outcome.payment.id),
        method: outcome.payment.method,
        amount: Money.fromSnapshot(outcome.payment.amount),
        externalReference: outcome.payment.externalReference,
        recordedAt,
      },
    };
  } catch {
    throw new RecordOrderPaymentError("INVALID_STATE");
  }
}

function isPaymentMethod(value: unknown): value is PaymentMethod {
  return value === "CASH" || value === "GCASH" || value === "MAYA" || value === "BANK_TRANSFER" || value === "CARD";
}

async function readOperationMarker(transaction: TransactionContext): Promise<string | null> {
  const rows = await transaction.query("select current_setting($1, true) as value", [INTERNAL_OPERATION_SETTING]);
  const value = rows[0]?.value;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mapRepositoryError(error: SalesRepositoryError): RecordOrderPaymentError {
  if (error.code === "IDEMPOTENCY_CONFLICT") return new RecordOrderPaymentError("IDEMPOTENCY_CONFLICT");
  if (error.code === "NOT_AUTHORIZED") return new RecordOrderPaymentError("NOT_AUTHORIZED");
  if (error.code === "INVALID_STATE") return new RecordOrderPaymentError("INVALID_STATE");
  return new RecordOrderPaymentError("PERSISTENCE_FAILED");
}
