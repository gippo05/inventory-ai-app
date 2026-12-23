import {
  Money,
  V1_OPERATING_CURRENCY,
  requireV1OperatingCurrency,
} from "../../../shared/primitives/money";
import type { OrderId, OrderItemId, PaymentId } from "./identifiers";

export const SALES_CHANNELS = ["PHYSICAL_STORE", "WHOLESALE", "SHOPEE", "LAZADA", "TIKTOK_SHOP"] as const;
export type SalesChannel = (typeof SALES_CHANNELS)[number];

export const PAYMENT_TERMS = ["PAY_NOW", "COD", "CREDIT_AR"] as const;
export type PaymentTerms = (typeof PAYMENT_TERMS)[number];

export const PAYMENT_METHODS = ["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CARD"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const FULFILLMENT_STATUSES = ["RESERVED", "FULFILLED", "CANCELLED"] as const;
export type FulfillmentStatus = (typeof FULFILLMENT_STATUSES)[number];

export const ORDER_ITEM_TARGET_TYPES = ["PRODUCT", "BUNDLE"] as const;
export type OrderItemTargetType = (typeof ORDER_ITEM_TARGET_TYPES)[number];

export const PRICE_TIERS = ["RETAIL", "TECHNICIAN"] as const;
export type PriceTier = (typeof PRICE_TIERS)[number];

export const PAYMENT_STATUSES = ["UNPAID", "PARTIALLY_PAID", "PAID"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export type SalesDomainErrorCode =
  | "INVALID_CURRENCY"
  | "INVALID_QUANTITY"
  | "INVALID_MANUAL_DISCOUNT"
  | "INVALID_PAYMENT"
  | "OVERPAYMENT_NOT_SUPPORTED"
  | "ZERO_TOTAL_SALE_UNSUPPORTED"
  | "INVALID_ORDER_STATE";

export class SalesDomainError extends Error {
  constructor(readonly code: SalesDomainErrorCode) {
    super(`Sales domain validation failed: ${code}`);
    this.name = "SalesDomainError";
  }
}

export interface OrderIdentity {
  readonly businessId: string;
  readonly locationId: string;
  readonly channel: SalesChannel;
  readonly paymentTerms: PaymentTerms;
  readonly fulfillmentStatus: FulfillmentStatus;
  readonly totalAmount: Money;
  readonly createdBy: string;
  readonly createdAt: Date;
  readonly fulfilledAt: Date | null;
}

export interface Order extends OrderIdentity {
  readonly id: OrderId;
}

export interface OrderItemSnapshot {
  readonly targetType: OrderItemTargetType;
  readonly targetId: string;
  readonly nameSnapshot: string;
  readonly skuSnapshot: string;
  readonly quantity: bigint;
  readonly selectedPriceTier: PriceTier | null;
  readonly baseUnitPrice: Money;
  readonly manualDiscountPerUnit: Money;
  readonly finalUnitPrice: Money;
  readonly lineTotal: Money;
  readonly unitCostSnapshot: Money | null;
  /** Historical virtual-bundle composition used to derive reservations. */
  readonly bundleComponentsSnapshot: readonly BundleComponentSnapshot[] | null;
}

export interface BundleComponentSnapshot {
  readonly productId: string;
  readonly requiredQuantity: bigint;
}

export const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");

/**
 * Canonicalizes the immutable Bundle composition stored with an OrderItem.
 *
 * The returned array and component objects are new values. This matters at
 * the application boundary: a Catalog projection is mutable working data,
 * while the OrderItem snapshot must be a detached, deterministically ordered
 * historical fact.
 */
export function normalizeBundleComponentsSnapshot(
  components: readonly BundleComponentSnapshot[] | null | undefined,
): readonly BundleComponentSnapshot[] | null {
  if (components === null || components === undefined) return null;
  if (components.length === 0) throw new SalesDomainError("INVALID_ORDER_STATE");

  const seen = new Set<string>();
  const normalized = components.map((component) => {
    if (!component || typeof component.productId !== "string"
      || component.productId.length === 0 || component.productId.trim() !== component.productId
      || seen.has(component.productId) || typeof component.requiredQuantity !== "bigint"
      || component.requiredQuantity <= BigInt(0) || component.requiredQuantity > MAX_PERSISTED_QUANTITY) {
      throw new SalesDomainError("INVALID_ORDER_STATE");
    }
    seen.add(component.productId);
    return { productId: component.productId, requiredQuantity: component.requiredQuantity };
  });

  return normalized.toSorted((left, right) => left.productId.localeCompare(right.productId));
}

/** Exact bigint multiplication for quantities persisted in PostgreSQL bigint columns. */
export function multiplyPersistedQuantities(left: bigint, right: bigint): bigint {
  if (typeof left !== "bigint" || typeof right !== "bigint"
    || left <= BigInt(0) || right <= BigInt(0) || left > MAX_PERSISTED_QUANTITY || right > MAX_PERSISTED_QUANTITY
    || left > MAX_PERSISTED_QUANTITY / right) {
    throw new SalesDomainError("INVALID_QUANTITY");
  }
  return left * right;
}

export interface OrderItem extends OrderItemSnapshot {
  readonly id: OrderItemId;
  readonly orderId: OrderId;
  readonly businessId: string;
  readonly createdAt: Date;
}

export interface PaymentRecord {
  readonly method: PaymentMethod;
  readonly amount: Money;
  readonly externalReference: string | null;
}

export interface Payment extends PaymentRecord {
  readonly id: PaymentId;
  readonly orderId: OrderId;
  readonly businessId: string;
  readonly recordedBy: string;
  readonly recordedAt: Date;
}

export interface PaymentDerivation {
  readonly paidAmount: Money;
  readonly outstandingAmount: Money;
  readonly paymentStatus: PaymentStatus;
}

export function assertOperatingMoney(money: Money): void {
  try {
    requireV1OperatingCurrency(money);
  } catch {
    throw new SalesDomainError("INVALID_CURRENCY");
  }
}

export function calculateOrderItemSnapshot(input: {
  readonly targetType: OrderItemTargetType;
  readonly targetId: string;
  readonly nameSnapshot: string;
  readonly skuSnapshot: string;
  readonly quantity: bigint;
  readonly selectedPriceTier: PriceTier | null;
  readonly baseUnitPrice: Money;
  readonly manualDiscountPerUnit?: Money | null;
  readonly unitCostSnapshot: Money | null;
  readonly bundleComponentsSnapshot?: readonly BundleComponentSnapshot[] | null;
}): OrderItemSnapshot {
  if (input.quantity <= BigInt(0) || input.quantity > MAX_PERSISTED_QUANTITY) {
    throw new SalesDomainError("INVALID_QUANTITY");
  }
  assertOperatingMoney(input.baseUnitPrice);
  if (input.baseUnitPrice.isNegative()) throw new SalesDomainError("INVALID_MANUAL_DISCOUNT");

  const discount = input.manualDiscountPerUnit ?? Money.zero(V1_OPERATING_CURRENCY);
  assertOperatingMoney(discount);
  if (discount.isNegative() || discount.compare(input.baseUnitPrice) > 0) {
    throw new SalesDomainError("INVALID_MANUAL_DISCOUNT");
  }
  if (input.unitCostSnapshot !== null) assertOperatingMoney(input.unitCostSnapshot);
  const bundleComponentsSnapshot = normalizeBundleComponentsSnapshot(input.bundleComponentsSnapshot);
  if (input.targetType === "BUNDLE" && bundleComponentsSnapshot === null) {
    throw new SalesDomainError("INVALID_ORDER_STATE");
  }
  if (input.targetType === "PRODUCT" && bundleComponentsSnapshot !== null) {
    throw new SalesDomainError("INVALID_ORDER_STATE");
  }

  const finalUnitPrice = input.baseUnitPrice.minus(discount);
  const lineTotal = finalUnitPrice.times(input.quantity);
  return {
    ...input,
    manualDiscountPerUnit: discount,
    finalUnitPrice,
    lineTotal,
    bundleComponentsSnapshot,
  };
}

export function sumOrderItems(items: readonly OrderItemSnapshot[]): Money {
  if (items.length === 0) throw new SalesDomainError("ZERO_TOTAL_SALE_UNSUPPORTED");
  let total = Money.zero(V1_OPERATING_CURRENCY);
  for (const item of items) total = total.plus(item.lineTotal);
  if (total.isNegative()) throw new SalesDomainError("INVALID_ORDER_STATE");
  return total;
}

export function derivePaymentState(
  totalAmount: Money,
  payments: readonly PaymentRecord[],
): PaymentDerivation {
  assertOperatingMoney(totalAmount);
  if (totalAmount.isNegative()) throw new SalesDomainError("INVALID_ORDER_STATE");

  let paidAmount = Money.zero(V1_OPERATING_CURRENCY);
  for (const payment of payments) {
    assertOperatingMoney(payment.amount);
    if (payment.amount.isNegative() || payment.amount.isZero()) {
      throw new SalesDomainError("INVALID_PAYMENT");
    }
    paidAmount = paidAmount.plus(payment.amount);
  }
  if (paidAmount.compare(totalAmount) > 0) throw new SalesDomainError("OVERPAYMENT_NOT_SUPPORTED");
  const outstandingAmount = totalAmount.minus(paidAmount);
  const paymentStatus: PaymentStatus = paidAmount.isZero()
    ? "UNPAID"
    : paidAmount.equals(totalAmount)
      ? "PAID"
      : "PARTIALLY_PAID";
  return { paidAmount, outstandingAmount, paymentStatus };
}

export function requirePhysicalStorePayNow(
  channel: SalesChannel,
  paymentTerms: PaymentTerms,
  totalAmount: Money,
): void {
  if (channel !== "PHYSICAL_STORE" || paymentTerms !== "PAY_NOW") {
    throw new SalesDomainError("INVALID_ORDER_STATE");
  }
  if (totalAmount.isZero()) throw new SalesDomainError("ZERO_TOTAL_SALE_UNSUPPORTED");
}
