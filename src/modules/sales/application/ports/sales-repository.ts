import type { ActorId, BusinessId, LocationId } from "../../../../shared/primitives/identifiers";
import type { Money } from "../../../../shared/primitives/money";
import type { TransactionContext } from "../../../../shared/primitives/transaction";
import type {
  FulfillmentStatus,
  Order,
  OrderItemSnapshot,
  PaymentRecord,
  PaymentMethod,
  PaymentTerms,
  SalesChannel,
} from "../../domain/entities";
import type { OrderId, OrderItemId, PaymentId } from "../../domain/identifiers";

export interface SalesOrderInsert {
  readonly id: OrderId;
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly channel: SalesChannel;
  readonly paymentTerms: PaymentTerms;
  readonly fulfillmentStatus: FulfillmentStatus;
  readonly totalAmount: Money;
  readonly createdBy: ActorId;
  readonly createdAt: Date;
  readonly fulfilledAt: Date | null;
}

export interface SalesOrderItemInsert extends OrderItemSnapshot {
  readonly id: OrderItemId;
  readonly businessId: BusinessId;
  readonly orderId: OrderId;
  readonly createdAt: Date;
}

export interface SalesPaymentInsert {
  readonly id: PaymentId;
  readonly businessId: BusinessId;
  readonly orderId: OrderId;
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly externalReference: string | null;
  readonly recordedBy: ActorId;
  readonly recordedAt: Date;
}

export interface ClaimSalesIdempotencyInput {
  readonly businessId: BusinessId;
  readonly operationNamespace: string;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly actorId: ActorId;
}

export interface SalesIdempotencyRecord {
  readonly id: string;
  readonly requestFingerprint: string;
  readonly outcome: unknown | null;
}

export type SalesIdempotencyClaim =
  | { readonly kind: "CLAIMED"; readonly recordId: string }
  | { readonly kind: "COMMITTED"; readonly record: SalesIdempotencyRecord };

export interface SalesOutboxInsert {
  readonly id: string;
  readonly businessId: BusinessId;
  readonly aggregateType: string;
  readonly aggregateId: OrderId;
  readonly eventType: string;
  readonly payload: unknown;
  readonly actorId: ActorId;
  readonly operationNamespace: string;
  readonly idempotencyKey: string;
}

export interface SalesRepository {
  claimIdempotency(input: ClaimSalesIdempotencyInput): Promise<SalesIdempotencyClaim>;
  completeIdempotency(recordId: string, outcome: unknown): Promise<void>;
  createOrder(input: SalesOrderInsert): Promise<void>;
  createOrderItems(input: readonly SalesOrderItemInsert[]): Promise<void>;
  createPayments(input: readonly SalesPaymentInsert[]): Promise<void>;
  lockOrderForWholesale(businessId: BusinessId, locationId: LocationId, orderId: OrderId): Promise<Order | null>;
  listOrderPayments(businessId: BusinessId, orderId: OrderId): Promise<readonly PaymentRecord[]>;
  markWholesaleFulfilled(businessId: BusinessId, locationId: LocationId, orderId: OrderId, fulfilledAt: Date): Promise<void>;
  markWholesaleCancelled(businessId: BusinessId, locationId: LocationId, orderId: OrderId): Promise<void>;
  appendOutboxEvent(input: SalesOutboxInsert): Promise<void>;
}

export interface SalesRepositoryFactory {
  forTransaction(context: TransactionContext): SalesRepository;
}

export type SalesRepositoryErrorCode =
  | "IDEMPOTENCY_CONFLICT"
  | "NOT_AUTHORIZED"
  | "INVALID_STATE"
  | "PERSISTENCE_FAILED";

export class SalesRepositoryError extends Error {
  constructor(
    readonly code: SalesRepositoryErrorCode,
    readonly transactionAborted = false,
    options?: { readonly cause?: unknown },
  ) {
    super(`Sales persistence failed: ${code}`, options);
    this.name = "SalesRepositoryError";
  }
}
