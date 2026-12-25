import { randomUUID } from "node:crypto";

import { Capability, hasCapability } from "../../../organization";
import type { ExecutionContext } from "../../../../shared/primitives/execution-context";
import { systemClock, type Clock } from "../../../../shared/primitives/clock";
import { Money, V1_OPERATING_CURRENCY } from "../../../../shared/primitives/money";
import { TransactionCommitError, type TransactionCommitErrorReason, type TransactionContext, type TransactionManager } from "../../../../shared/primitives/transaction";
import { derivePaymentState, SalesDomainError, type Order, type PaymentMethod, type PaymentRecord, type PaymentStatus } from "../../domain/entities";
import { asOrderId, asPaymentId, type OrderId, type PaymentId } from "../../domain/identifiers";
import { SalesRepositoryError, type SalesIdempotencyRecord, type SalesRepositoryErrorCode, type SalesRepositoryFactory } from "../ports/sales-repository";
import type { SalesExecutionContextProvider } from "../ports/sales-context";

export const RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE = "sales.record-order-payment" as const;
export const ORDER_PAYMENT_RECORDED_EVENT_TYPE = "sales.order_payment_recorded.v1" as const;

const ORDER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface RecordOrderPaymentCommand {
  readonly orderId: OrderId;
  readonly idempotencyKey: string;
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly externalReference?: string | null;
}

interface NormalizedRecordOrderPaymentCommand {
  readonly orderId: OrderId;
  readonly idempotencyKey: string;
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly externalReference: string | null;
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
  constructor(
    readonly code: RecordOrderPaymentErrorCode,
    options?: { readonly cause?: unknown },
  ) {
    super(`RecordOrderPayment failed: ${code}`, options);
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

type EligibleWholesaleOrder = Order & {
  readonly channel: "WHOLESALE";
  readonly paymentTerms: "COD" | "CREDIT_AR";
  readonly fulfillmentStatus: "RESERVED" | "FULFILLED";
};

const COMMIT_ERROR_MAP = {
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INVALID_STATE: "INVALID_STATE",
  CONFLICT: "PERSISTENCE_FAILED",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<TransactionCommitErrorReason, RecordOrderPaymentErrorCode>;

const SALES_REPOSITORY_ERROR_MAP = {
  IDEMPOTENCY_CONFLICT: "IDEMPOTENCY_CONFLICT",
  NOT_AUTHORIZED: "NOT_AUTHORIZED",
  INVALID_STATE: "INVALID_STATE",
  PERSISTENCE_FAILED: "PERSISTENCE_FAILED",
} as const satisfies Record<SalesRepositoryErrorCode, RecordOrderPaymentErrorCode>;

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
    if (!hasCapability(context.role, Capability.MANAGE_WHOLESALE)) throw new RecordOrderPaymentError("NOT_AUTHORIZED");

    const normalized = normalizeCommand(command);
    validateCommand(normalized);
    const requestFingerprint = canonicalFingerprint(normalized, context);

    try {
      return await this.transactions.withinActorTransaction(context.actorId, (transaction) =>
        transaction.withOperationScope(RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE, (scopedTransaction) =>
          this.executeScoped(scopedTransaction, context, normalized, requestFingerprint),
        ),
      );
    } catch (error) {
      if (!(error instanceof Error)) throw new RecordOrderPaymentError("PERSISTENCE_FAILED", { cause: error });
      throw mapRecordOrderPaymentError(error);
    }
  }

  private async executeScoped(
    scopedTransaction: TransactionContext,
    context: ExecutionContext,
    command: NormalizedRecordOrderPaymentCommand,
    requestFingerprint: string,
  ): Promise<RecordOrderPaymentResult> {
    const sales = this.salesRepositories.forTransaction(scopedTransaction);
    const claim = await sales.claimIdempotency({
      businessId: context.businessId,
      operationNamespace: RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE,
      idempotencyKey: command.idempotencyKey,
      requestFingerprint,
      actorId: context.actorId,
    });
    if (claim.kind === "COMMITTED") return decodeOutcome(claim.record, requestFingerprint);

    const order = await sales.lockOrderForWholesale(context.businessId, context.locationId, command.orderId);
    assertEligibleOrder(order);

    const existingPayments = await sales.listOrderPayments(context.businessId, order.id);
    const nextState = computeNextPaymentState(order, existingPayments, command);
    const recordedAt = this.clock.now();
    const paymentId = asPaymentId(randomUUID());

    await sales.createPayments([{
      id: paymentId, businessId: context.businessId, orderId: order.id, method: command.method,
      amount: command.amount, externalReference: command.externalReference,
      recordedBy: context.actorId, recordedAt,
    }]);

    const outcome = createOutcome(order, nextState, paymentId, recordedAt, command);
    await appendPaymentOutboxEvent(sales, context, order, nextState, paymentId, recordedAt, command);
    await sales.completeIdempotency(claim.recordId, outcome);
    return mapOutcome(outcome);
  }
}

function computeNextPaymentState(
  order: EligibleWholesaleOrder,
  existingPayments: readonly PaymentRecord[],
  command: RecordOrderPaymentCommand,
): ReturnType<typeof derivePaymentState> {
  const currentState = deriveOrderPaymentState(order.totalAmount, existingPayments);
  if (currentState.outstandingAmount.isZero()) throw new RecordOrderPaymentError("INVALID_PAYMENT_AMOUNT");
  if (command.amount.compare(currentState.outstandingAmount) > 0) throw new RecordOrderPaymentError("OVERPAYMENT_NOT_SUPPORTED");
  const payment: PaymentRecord = {
    method: command.method,
    amount: command.amount,
    externalReference: command.externalReference ?? null,
  };
  return derivePaymentState(order.totalAmount, [...existingPayments, payment]);
}

function deriveOrderPaymentState(
  totalAmount: Money,
  payments: readonly PaymentRecord[],
): ReturnType<typeof derivePaymentState> {
  try {
    return derivePaymentState(totalAmount, payments);
  } catch (error) {
    if (error instanceof SalesDomainError) throw new RecordOrderPaymentError("INVALID_STATE", { cause: error });
    throw error;
  }
}

function appendPaymentOutboxEvent(
  sales: ReturnType<SalesRepositoryFactory["forTransaction"]>,
  context: ExecutionContext,
  order: EligibleWholesaleOrder,
  nextState: ReturnType<typeof derivePaymentState>,
  paymentId: PaymentId,
  recordedAt: Date,
  command: RecordOrderPaymentCommand,
): Promise<void> {
  return sales.appendOutboxEvent({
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
}

function trimOrEmpty(value: PersistedValue): string {
  return isText(value) ? value.trim() : "";
}

function normalizeCommand(command: RecordOrderPaymentCommand): NormalizedRecordOrderPaymentCommand {
  const rawRef = command?.externalReference ?? "";
  if (!isText(rawRef)) throw new RecordOrderPaymentError("INVALID_STATE");
  const trimmedRef = rawRef.trim();
  if (trimmedRef.length > 200) throw new RecordOrderPaymentError("INVALID_STATE");
  return {
    orderId: asOrderId(trimOrEmpty(command?.orderId)),
    idempotencyKey: trimOrEmpty(command?.idempotencyKey),
    method: command?.method,
    amount: command?.amount,
    externalReference: trimmedRef || null,
  };
}

function validateCommand(command: NormalizedRecordOrderPaymentCommand): void {
  if (!ORDER_ID_PATTERN.test(command.orderId) || !/^[\s\S]{1,200}$/u.test(command.idempotencyKey)) {
    throw new RecordOrderPaymentError("INVALID_STATE");
  }
  if (!isPaymentMethod(command.method)) throw new RecordOrderPaymentError("INVALID_PAYMENT_METHOD");
  if (!(command.amount instanceof Money) || command.amount.currency !== V1_OPERATING_CURRENCY) {
    throw new RecordOrderPaymentError("INVALID_PAYMENT_AMOUNT");
  }
  if (command.amount.minorUnits <= BigInt(0)) throw new RecordOrderPaymentError("INVALID_PAYMENT_AMOUNT");
}

function canonicalFingerprint(command: NormalizedRecordOrderPaymentCommand, context: ExecutionContext): string {
  return JSON.stringify({
    operationNamespace: RECORD_ORDER_PAYMENT_OPERATION_NAMESPACE,
    businessId: context.businessId,
    locationId: context.locationId,
    orderId: command.orderId,
    method: command.method,
    amount: command.amount.toSnapshot(),
    externalReference: command.externalReference,
  });
}

function assertEligibleOrder(order: Order | null): asserts order is EligibleWholesaleOrder {
  if (!order) throw new RecordOrderPaymentError("ORDER_NOT_FOUND");
  if (order.channel !== "WHOLESALE") throw new RecordOrderPaymentError("INVALID_STATE");
  if (order.paymentTerms !== "COD" && order.paymentTerms !== "CREDIT_AR") {
    throw new RecordOrderPaymentError("INVALID_PAYMENT_TERMS");
  }
  if (order.fulfillmentStatus !== "RESERVED" && order.fulfillmentStatus !== "FULFILLED") {
    throw new RecordOrderPaymentError("INVALID_FULFILLMENT_STATE");
  }
}

function createOutcome(
  order: EligibleWholesaleOrder,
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

type PersistedValue = SalesIdempotencyRecord["outcome"];
const ALLOWED_FULFILLMENT = new Set<string>(["RESERVED", "FULFILLED"]);
const ALLOWED_TERMS = new Set<string>(["COD", "CREDIT_AR"]);
const ALLOWED_PAYMENT_STATUS = new Set<string>(["UNPAID", "PARTIALLY_PAID", "PAID"]);
const ALLOWED_PAYMENT_METHODS = new Set<string>(["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CARD"]);

function isText(value: PersistedValue): value is string {
  return typeof value === "string";
}

function ownField(record: PersistedValue, key: string): PersistedValue {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
  const desc = Object.getOwnPropertyDescriptor(record, key);
  return desc && "value" in desc ? desc.value : undefined;
}

function decodeOutcome(record: SalesIdempotencyRecord, requestFingerprint: string): RecordOrderPaymentResult {
  if (record.requestFingerprint !== requestFingerprint) throw new RecordOrderPaymentError("IDEMPOTENCY_CONFLICT");
  if (!isOutcome(record.outcome)) throw new RecordOrderPaymentError("INVALID_STATE");
  return mapOutcome(record.outcome);
}

function isPaymentEntry(value: PersistedValue): boolean {
  const id = ownField(value, "id");
  const method = ownField(value, "method");
  const recordedAt = ownField(value, "recordedAt");
  const externalReference = ownField(value, "externalReference");
  return isText(id) && isPaymentMethod(method) && isText(recordedAt) && !Number.isNaN(Date.parse(recordedAt))
    && (externalReference === null || isText(externalReference));
}

function isOutcome(value: unknown): value is RecordOrderPaymentOutcome {
  const fulfillment = ownField(value, "fulfillmentStatus");
  const terms = ownField(value, "paymentTerms");
  const status = ownField(value, "paymentStatus");
  return ownField(value, "kind") === "RECORD_ORDER_PAYMENT"
    && ownField(value, "channel") === "WHOLESALE"
    && isText(fulfillment) && ALLOWED_FULFILLMENT.has(fulfillment)
    && isText(terms) && ALLOWED_TERMS.has(terms)
    && isText(status) && ALLOWED_PAYMENT_STATUS.has(status)
    && isText(ownField(value, "orderId"))
    && isPaymentEntry(ownField(value, "payment"));
}

function mapOutcome(outcome: RecordOrderPaymentOutcome): RecordOrderPaymentResult {
  try {
    const recordedAt = new Date(outcome.payment.recordedAt);
    if (Number.isNaN(recordedAt.valueOf())) throw new TypeError("invalid payment date");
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

function isPaymentMethod(value: PersistedValue): value is PaymentMethod {
  return isText(value) && ALLOWED_PAYMENT_METHODS.has(value);
}

function resolvePaymentErrorCode(error: Error): RecordOrderPaymentErrorCode {
  if (error instanceof TransactionCommitError) return COMMIT_ERROR_MAP[error.reason];
  if (error instanceof SalesRepositoryError) return SALES_REPOSITORY_ERROR_MAP[error.code];
  return "PERSISTENCE_FAILED";
}

function mapRecordOrderPaymentError(error: Error): RecordOrderPaymentError {
  if (error instanceof RecordOrderPaymentError) return error;
  return new RecordOrderPaymentError(resolvePaymentErrorCode(error), { cause: error });
}
