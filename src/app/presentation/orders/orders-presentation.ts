import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import {
  defineCurrency,
  parseDecimalMoney,
  V1_OPERATING_CURRENCY,
  type MoneySnapshot,
} from "../../../shared/primitives/money";
import type {
  OrderChannel,
  OrderDetailViewModel,
  OrderFulfillmentStatus,
  OrderItemViewModel,
  OrderPaymentMethod,
  OrderPaymentStatus,
  OrderPaymentTerms,
  OrderPriceTier,
  OrdersActorViewModel,
  OrdersFilterViewModel,
  OrderTargetType,
} from "./orders-view-model";

const PHP_DEFINITION = defineCurrency("PHP", 2);
const ZERO = BigInt(0);
const MAX_SIGNED_64 = BigInt("9223372036854775807");

export const ORDER_PAYMENT_METHODS = ["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CARD"] as const;
export const ORDER_CHANNELS = ["PHYSICAL_STORE", "WHOLESALE", "SHOPEE", "LAZADA", "TIKTOK_SHOP"] as const;
export const ORDER_FULFILLMENT_STATUSES = ["RESERVED", "FULFILLED", "CANCELLED"] as const;
export const ORDER_PAYMENT_STATUSES = ["UNPAID", "PARTIALLY_PAID", "PAID"] as const;
export const ORDER_PAYMENT_TERMS = ["PAY_NOW", "COD", "CREDIT_AR"] as const;

export type OrderMoneyInputResult =
  | { readonly ok: true; readonly snapshot: MoneySnapshot }
  | { readonly ok: false; readonly reason: "INVALID_AMOUNT" | "MONEY_OUT_OF_RANGE" };

export function roleLabel(role: ExecutionContext["role"]): OrdersActorViewModel["roleLabel"] {
  if (role === "OWNER") return "Owner";
  if (role === "MANAGER") return "Manager";
  return "Cashier";
}

export function actorViewModel(context: ExecutionContext, displayName: string, canManageWholesale: boolean): OrdersActorViewModel {
  const parts = displayName.trim().split(/\s+/u).filter(Boolean);
  const initials = parts.slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "").join("") || "U";
  return {
    displayName,
    roleLabel: roleLabel(context.role),
    initials,
    canManageWholesale,
    canViewCost: context.role !== "CASHIER",
  };
}

export function formatOrderMoney(value: MoneySnapshot | null | undefined): string {
  if (!value || value.currency !== V1_OPERATING_CURRENCY || !/^-?\d+$/u.test(value.minorUnits)) return "Not set";
  try {
    const valueMinorUnits = BigInt(value.minorUnits);
    const negative = valueMinorUnits < ZERO;
    const absolute = negative ? -valueMinorUnits : valueMinorUnits;
    const whole = absolute / BigInt(100);
    const fraction = (absolute % BigInt(100)).toString().padStart(2, "0");
    return `${negative ? "-" : ""}PHP ${new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(whole)}.${fraction}`;
  } catch {
    return "Not set";
  }
}

export function formatOrderQuantity(value: string | bigint): string {
  try {
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(typeof value === "bigint" ? value : BigInt(value));
  } catch {
    return "—";
  }
}

export function orderChannelLabel(channel: OrderChannel): string {
  if (channel === "PHYSICAL_STORE") return "Physical Store";
  if (channel === "WHOLESALE") return "Wholesale";
  if (channel === "TIKTOK_SHOP") return "TikTok Shop";
  return channel[0] + channel.slice(1).toLowerCase();
}

export function orderFulfillmentLabel(status: OrderFulfillmentStatus): string {
  return status[0] + status.slice(1).toLowerCase();
}

export function orderPaymentStatusLabel(status: OrderPaymentStatus): string {
  if (status === "PARTIALLY_PAID") return "Partially paid";
  return status[0] + status.slice(1).toLowerCase();
}

export function orderPaymentTermsLabel(terms: OrderPaymentTerms): string {
  if (terms === "PAY_NOW") return "Pay now";
  if (terms === "CREDIT_AR") return "Credit AR";
  return "COD";
}

export function orderPaymentMethodLabel(method: OrderPaymentMethod): string {
  if (method === "GCASH") return "GCash";
  if (method === "MAYA") return "Maya";
  if (method === "BANK_TRANSFER") return "Bank transfer";
  if (method === "CASH") return "Cash";
  return "Card";
}

export function orderTargetLabel(targetType: OrderTargetType): string {
  return targetType === "PRODUCT" ? "Product" : "Bundle";
}

export function orderPriceTierLabel(tier: OrderPriceTier | null): string {
  if (tier === "RETAIL") return "Retail";
  if (tier === "TECHNICIAN") return "Technician";
  return "Negotiated";
}

interface StatusBadgeAccessibility {
  readonly visibleText: string;
  readonly ariaLabel: string;
}

export function statusBadgeAccessibility(category: string, value: string): StatusBadgeAccessibility {
  return { visibleText: value, ariaLabel: `${category}: ${value}` };
}

/** Reuses one Orders operation identity until an explicit new attempt starts. */
export function getOrderAttemptKey(previousKey: string | null, startNew = false): string {
  if (previousKey && !startNew) return previousKey;
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function isIdempotencyConflict(code: string | undefined): boolean {
  return code === "IDEMPOTENCY_CONFLICT";
}

export function dateTimeLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "—";
  return date.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

export function orderStatusClass(value: string): string {
  return value.toLocaleLowerCase().replaceAll("_", "-");
}

export function paymentCollectionEligible(order: Pick<OrderDetailViewModel, "channel" | "paymentTerms" | "fulfillmentStatus" | "outstandingAmount" | "paymentStatus">): boolean {
  return order.channel === "WHOLESALE"
    && (order.paymentTerms === "COD" || order.paymentTerms === "CREDIT_AR")
    && (order.fulfillmentStatus === "RESERVED" || order.fulfillmentStatus === "FULFILLED")
    && order.paymentStatus !== "PAID"
    && minorUnits(order.outstandingAmount) > ZERO;
}

export function parseOrderMoneyInput(rawValue: string, allowEmpty = false): OrderMoneyInputResult {
  if (allowEmpty && rawValue.trim() === "") return { ok: true, snapshot: { minorUnits: "0", currency: V1_OPERATING_CURRENCY } };
  const parsed = parseDecimalMoney(rawValue, PHP_DEFINITION);
  if (!parsed.ok) return { ok: false, reason: parsed.error.code === "MONEY_OUT_OF_RANGE" ? "MONEY_OUT_OF_RANGE" : "INVALID_AMOUNT" };
  return { ok: true, snapshot: parsed.value.toSnapshot() };
}

export function minorUnits(value: MoneySnapshot | null | undefined): bigint {
  if (!value || value.currency !== V1_OPERATING_CURRENCY || !/^-?\d+$/u.test(value.minorUnits)) return BigInt(-1);
  try {
    return BigInt(value.minorUnits);
  } catch {
    return BigInt(-1);
  }
}

interface PreviewLineInput {
  readonly quantity: string;
  readonly negotiatedBaseUnitPrice: string;
  readonly discountPerUnit: string;
}

interface PreviewTotal {
  readonly total: MoneySnapshot;
  readonly valid: boolean;
}

const WHOLE_UNIT_QUANTITY = /^[1-9]\d*$/u;
const NON_NEGATIVE_MONEY = /^[0-9]+(?:\.[0-9]{1,2})?$/u;
const REJECTED_PREVIEW: PreviewTotal = { total: { minorUnits: "0", currency: V1_OPERATING_CURRENCY }, valid: false };

function previewLineMinorUnits(line: PreviewLineInput): bigint | null {
  if (!WHOLE_UNIT_QUANTITY.test(line.quantity)) return null;
  if (!NON_NEGATIVE_MONEY.test(line.negotiatedBaseUnitPrice)) return null;
  if (line.discountPerUnit !== "" && !NON_NEGATIVE_MONEY.test(line.discountPerUnit)) return null;
  const price = parseOrderMoneyInput(line.negotiatedBaseUnitPrice);
  const discount = parseOrderMoneyInput(line.discountPerUnit, true);
  if (!price.ok || !discount.ok) return null;
  const priceMinor = minorUnits(price.snapshot);
  const discountMinor = minorUnits(discount.snapshot);
  if (discountMinor > priceMinor) return null;
  const lineTotal = (priceMinor - discountMinor) * BigInt(line.quantity);
  if (lineTotal < ZERO) return null;
  return lineTotal;
}

export function exactPreviewTotal(lines: readonly PreviewLineInput[]): PreviewTotal {
  let total = ZERO;
  for (const line of lines) {
    const lineTotal = previewLineMinorUnits(line);
    if (lineTotal === null) return REJECTED_PREVIEW;
    total += lineTotal;
    if (total > MAX_SIGNED_64) return REJECTED_PREVIEW;
  }
  return { total: { minorUnits: total.toString(), currency: V1_OPERATING_CURRENCY }, valid: lines.length > 0 };
}

export function wholesaleCreateErrorMessage(code: string): string {
  if (code === "INSUFFICIENT_AVAILABLE") return "Available stock changed before the order could be reserved. Review quantities and try again.";
  if (code === "TARGET_NOT_FOUND" || code === "TARGET_INACTIVE") return "A selected Product or Bundle is no longer available. Review the transient order draft.";
  if (code === "INVALID_NEGOTIATED_PRICE") return "Every line needs a valid nonnegative negotiated PHP price.";
  if (code === "INVALID_MANUAL_DISCOUNT") return "The fixed PHP discount cannot exceed the negotiated price.";
  if (code === "INSUFFICIENT_PAYMENT") return "PAY_NOW requires an applied Payment equal to the authoritative order total.";
  if (code === "OVERPAYMENT_NOT_SUPPORTED") return "The initial applied Payment cannot exceed the order total.";
  if (code === "IDEMPOTENCY_CONFLICT") return "This create key was used with different order details. Start a new attempt; the draft is preserved.";
  if (code === "NOT_AUTHORIZED") return "Only an Owner or Manager can create Wholesale Orders.";
  if (code === "INVALID_PAYMENT_METHOD") return "Choose one supported actual Payment method.";
  if (code === "INVALID_PAYMENT_TERMS") return "Choose PAY_NOW, COD, or CREDIT_AR.";
  return "Wholesale Order was not confirmed. The transient draft is unchanged.";
}

export function lifecycleErrorMessage(code: string, action: "FULFILL" | "CANCEL"): string {
  if (code === "INVALID_FULFILLMENT_STATE") return `This Wholesale Order cannot be ${action === "FULFILL" ? "fulfilled" : "cancelled"} from its current state.`;
  if (code === "ORDER_NOT_FOUND") return "The selected Order is not available in this Business and Location.";
  if (code === "IDEMPOTENCY_CONFLICT") return "This lifecycle action key was already used with different details. Start a new action.";
  if (code === "NOT_AUTHORIZED") return "Only an Owner or Manager can perform this Wholesale lifecycle action.";
  return "The lifecycle action was not confirmed. No presentation state was assumed.";
}

export function paymentErrorMessage(code: string): string {
  if (code === "INVALID_PAYMENT_AMOUNT") return "Enter a positive applied amount that does not exceed the current outstanding balance.";
  if (code === "OVERPAYMENT_NOT_SUPPORTED") return "The applied amount exceeds the current outstanding balance.";
  if (code === "INVALID_PAYMENT_METHOD") return "Choose a supported actual Payment method.";
  if (code === "INVALID_PAYMENT_TERMS") return "Only COD and CREDIT_AR Wholesale Orders accept later Payments.";
  if (code === "INVALID_FULFILLMENT_STATE") return "Only RESERVED or FULFILLED Wholesale Orders accept later Payments.";
  if (code === "IDEMPOTENCY_CONFLICT") return "This payment key was used with different details. Start a new payment attempt.";
  if (code === "ORDER_NOT_FOUND") return "The Order is not available in this Business and Location.";
  if (code === "NOT_AUTHORIZED") return "Only an Owner or Manager can record later Wholesale Payments.";
  return "The Payment was not recorded. Review the form and try again.";
}

export function orderQueryErrorMessage(code: string): string {
  if (code === "UNAUTHENTICATED") return "Sign in with an active Business membership to view Orders.";
  if (code === "NOT_AUTHORIZED") return "Your current membership cannot view Orders in this workspace.";
  if (code === "INVALID_FILTER") return "One or more Order filters are invalid. Review the selection and try again.";
  return "Orders could not be loaded. No business data was changed.";
}

export function normalizeFilterForView(input: {
  readonly search?: string;
  readonly channel?: OrderChannel;
  readonly fulfillmentStatus?: OrderFulfillmentStatus;
  readonly paymentStatus?: OrderPaymentStatus;
  readonly paymentTerms?: OrderPaymentTerms;
  readonly fromDate?: Date;
  readonly toDate?: Date;
}): OrdersFilterViewModel {
  return {
    search: input.search ?? "",
    channel: input.channel ?? "ALL",
    fulfillmentStatus: input.fulfillmentStatus ?? "ALL",
    paymentStatus: input.paymentStatus ?? "ALL",
    paymentTerms: input.paymentTerms ?? "ALL",
    fromDate: input.fromDate ? input.fromDate.toISOString().slice(0, 10) : "",
    toDate: input.toDate ? input.toDate.toISOString().slice(0, 10) : "",
  } as OrdersFilterViewModel;
}

export function itemHasNegotiatedPrice(item: Pick<OrderItemViewModel, "selectedPriceTier">): boolean {
  return item.selectedPriceTier === null;
}
