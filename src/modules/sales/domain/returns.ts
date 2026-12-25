import type { ActorId, BusinessId, LocationId } from "../../../shared/primitives/identifiers";
import { Money, V1_OPERATING_CURRENCY } from "../../../shared/primitives/money";
import type { OrderId, OrderItemId } from "./identifiers";

export const RETURN_ITEM_STATES = ["RECORDED", "RECEIVED", "INSPECTED"] as const;
export type ReturnItemState = "RECORDED" | "RECEIVED" | "INSPECTED";
export const REFUND_REQUEST_STATUSES = ["PENDING", "APPROVED", "REJECTED"] as const;
export type RefundRequestStatus = "PENDING" | "APPROVED" | "REJECTED";
export const REFUND_STATUSES = ["NONE", "PARTIALLY_REFUNDED", "REFUNDED"] as const;
export type RefundStatus = "NONE" | "PARTIALLY_REFUNDED" | "REFUNDED";
export const RETURN_TARGET_TYPES = ["PRODUCT", "BUNDLE"] as const;
export type ReturnTargetType = "PRODUCT" | "BUNDLE";
export const HISTORICAL_BUNDLE_SOURCES = ["ORDER_ITEM_SNAPSHOT", "LEGACY_SALE_MOVEMENTS"] as const;
export type HistoricalBundleSource = "ORDER_ITEM_SNAPSHOT" | "LEGACY_SALE_MOVEMENTS" | null;
export interface HistoricalReturnComponent {
  /** Product identity captured from the original sale, never current Catalog state. */
  readonly productId: string;
  /** Decimal string used by the JSON persistence representation. */
  readonly requiredQuantity: string;
}

export interface Return {
  readonly id: string;
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly orderId: OrderId;
  readonly reason: string;
  readonly requestedBy: ActorId;
  readonly recordedAt: Date;
}

export interface ReturnItem {
  readonly id: string;
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly returnId: string;
  readonly orderId: OrderId;
  readonly orderItemId: OrderItemId;
  readonly quantity: bigint;
  readonly targetType: ReturnTargetType;
  readonly targetId: string;
  readonly state: ReturnItemState;
  readonly historicalComponents: readonly HistoricalReturnComponent[] | null;
  readonly historicalBundleSource: HistoricalBundleSource;
  readonly receivedBy: ActorId | null;
  readonly receivedAt: Date | null;
  readonly sellableQuantity: bigint | null;
  readonly unsellableQuantity: bigint | null;
  readonly inspectedBy: ActorId | null;
  readonly inspectedAt: Date | null;
  readonly inspectionNote: string | null;
}

export interface RefundRequest {
  readonly id: string;
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly orderId: OrderId;
  readonly returnId: string | null;
  readonly returnItemId: string | null;
  readonly amount: Money;
  readonly reason: string;
  readonly status: RefundRequestStatus;
  readonly requestedBy: ActorId;
  readonly requestedAt: Date;
  readonly decidedBy: ActorId | null;
  readonly decidedAt: Date | null;
}

export interface Refund {
  readonly id: string;
  readonly businessId: BusinessId;
  readonly locationId: LocationId;
  readonly orderId: OrderId;
  readonly refundRequestId: string;
  readonly returnId: string | null;
  readonly returnItemId: string | null;
  readonly amount: Money;
  readonly approvedBy: ActorId;
  readonly refundedAt: Date;
}

export const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");

export type ReturnWorkflowErrorCode = "UNAUTHENTICATED" | "NOT_AUTHORIZED" | "ORDER_NOT_FOUND"
  | "RETURN_NOT_FOUND" | "REFUND_REQUEST_NOT_FOUND" | "INVALID_STATE" | "INVALID_QUANTITY"
  | "OVER_RETURN" | "INVALID_REFUND_AMOUNT" | "REFUND_EXCEEDS_REFUNDABLE"
  | "HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE" | "IDEMPOTENCY_CONFLICT" | "PERSISTENCE_FAILED";

export class ReturnWorkflowError extends Error {
  constructor(
    readonly code: ReturnWorkflowErrorCode,
    options?: { readonly cause?: unknown },
  ) {
    super(`Return workflow failed: ${code}`, options);
    this.name = "ReturnWorkflowError";
  }
}

export function isReturnItemState(value: string): value is ReturnItemState {
  return RETURN_ITEM_STATES.some((state) => state === value);
}

export function isRefundRequestStatus(value: string): value is RefundRequestStatus {
  return REFUND_REQUEST_STATUSES.some((status) => status === value);
}

/** Validates the positive whole-unit quantity stored by ReturnItem. */
export function assertPositiveReturnQuantity(quantity: bigint): void {
  if (typeof quantity !== "bigint" || quantity <= BigInt(0) || quantity > MAX_PERSISTED_QUANTITY) {
    throw new ReturnWorkflowError("INVALID_QUANTITY");
  }
}

/** Validates the immutable historical composition used for a Bundle Return. */
export function assertHistoricalBundleComponents(components: readonly HistoricalReturnComponent[]): void {
  if (!Array.isArray(components) || components.length === 0) throw new ReturnWorkflowError("INVALID_STATE");
  const productIds = new Set<string>();
  for (const component of components) {
    if (!component || typeof component.productId !== "string"
      || !component.productId.trim() || component.productId.trim() !== component.productId
      || productIds.has(component.productId)) {
      throw new ReturnWorkflowError("INVALID_STATE");
    }
    if (typeof component.requiredQuantity !== "string" || !/^\d+$/u.test(component.requiredQuantity)
      || BigInt(component.requiredQuantity) <= BigInt(0)
      || BigInt(component.requiredQuantity) > MAX_PERSISTED_QUANTITY) {
      throw new ReturnWorkflowError("INVALID_STATE");
    }
    productIds.add(component.productId);
  }
}

/**
 * Expands whole historical Bundle units into deterministic Product demands.
 * Every multiplication is bounded before it is performed so no JS bigint can
 * produce a value PostgreSQL cannot persist in a bigint column.
 */
export function expandHistoricalBundleComponents(
  components: readonly HistoricalReturnComponent[],
  sellableQuantity: bigint,
): readonly { readonly productId: string; readonly quantity: bigint }[] {
  assertHistoricalBundleComponents(components);
  if (typeof sellableQuantity !== "bigint" || sellableQuantity <= BigInt(0) || sellableQuantity > MAX_PERSISTED_QUANTITY) {
    throw new ReturnWorkflowError("INVALID_QUANTITY");
  }

  return components.map((component) => {
    const requiredQuantity = BigInt(component.requiredQuantity);
    if (requiredQuantity > MAX_PERSISTED_QUANTITY / sellableQuantity) {
      throw new ReturnWorkflowError("INVALID_QUANTITY");
    }
    return { productId: component.productId, quantity: requiredQuantity * sellableQuantity };
  }).sort((left, right) => left.productId.localeCompare(right.productId));
}

export function assertReturnQuantity(quantity: bigint, sold: bigint, alreadyReturned: bigint): void {
  assertPositiveReturnQuantity(quantity);
  if (alreadyReturned < BigInt(0) || sold <= BigInt(0) || quantity + alreadyReturned > sold) {
    throw new ReturnWorkflowError("OVER_RETURN");
  }
}

export function assertInspection(state: ReturnItemState, quantity: bigint, sellable: bigint, unsellable: bigint): void {
  if (state !== "RECEIVED") throw new ReturnWorkflowError("INVALID_STATE");
  assertPositiveReturnQuantity(quantity);
  if (typeof sellable !== "bigint" || typeof unsellable !== "bigint"
    || sellable < BigInt(0) || unsellable < BigInt(0)
    || sellable > MAX_PERSISTED_QUANTITY || unsellable > MAX_PERSISTED_QUANTITY
    || sellable + unsellable !== quantity) {
    throw new ReturnWorkflowError("INVALID_QUANTITY");
  }
}

interface DerivedRefundState {
  readonly refundedAmount: Money;
  readonly netPaidAmount: Money;
  readonly refundableAmount: Money;
  readonly refundStatus: RefundStatus;
}

function createDerivedRefundState(paidAmount: Money, refunded: bigint): DerivedRefundState {
  const net = Money.fromMinorUnits(paidAmount.minorUnits - refunded, paidAmount.currency);
  return {
    refundedAmount: Money.fromMinorUnits(refunded, paidAmount.currency),
    netPaidAmount: net,
    refundableAmount: net,
    refundStatus: refunded === BigInt(0) ? "NONE" : refunded === paidAmount.minorUnits ? "REFUNDED" : "PARTIALLY_REFUNDED",
  };
}

export function deriveRefundState(paidAmount: Money, refunds: readonly Money[]): {
  readonly refundedAmount: Money; readonly netPaidAmount: Money;
  readonly refundableAmount: Money; readonly refundStatus: RefundStatus;
} {
  if (paidAmount.currency !== V1_OPERATING_CURRENCY || paidAmount.isNegative()) {
    throw new ReturnWorkflowError("INVALID_REFUND_AMOUNT");
  }
  let refunded = BigInt(0);
  for (const amount of refunds) {
    if (amount.currency !== paidAmount.currency || amount.minorUnits <= BigInt(0)) {
      throw new ReturnWorkflowError("INVALID_REFUND_AMOUNT");
    }
    refunded += amount.minorUnits;
  }
  if (refunded > paidAmount.minorUnits) throw new ReturnWorkflowError("REFUND_EXCEEDS_REFUNDABLE");
  return createDerivedRefundState(paidAmount, refunded);
}

export function assertRefundAmount(amount: Money, refundableAmount: Money): void {
  if (!(amount instanceof Money) || amount.currency !== V1_OPERATING_CURRENCY || amount.minorUnits <= BigInt(0)
    || amount.minorUnits > MAX_PERSISTED_QUANTITY) throw new ReturnWorkflowError("INVALID_REFUND_AMOUNT");
  if (amount.compare(refundableAmount) > 0) throw new ReturnWorkflowError("REFUND_EXCEEDS_REFUNDABLE");
}
