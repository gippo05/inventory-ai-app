import {
  defineCurrency,
  parseDecimalMoney,
  V1_OPERATING_CURRENCY,
  type MoneySnapshot,
} from "../../../shared/primitives/money";
import type {
  PosCartLine,
  PosCheckoutErrorCode,
  PosPriceTier,
  PosSellableViewModel,
  PosTargetType,
} from "./pos-view-model";

export const POS_PAYMENT_METHODS = ["CASH", "GCASH", "MAYA", "BANK_TRANSFER", "CARD"] as const;

const PHP_DEFINITION = defineCurrency("PHP", 2);
const ZERO = BigInt(0);
const MAX_SIGNED_64 = BigInt("9223372036854775807");

export type PosQuantityParseResult =
  | { readonly ok: true; readonly value: bigint }
  | { readonly ok: false; readonly reason: "INVALID_QUANTITY" };

export type PosMoneyParseResult =
  | { readonly ok: true; readonly value: bigint }
  | { readonly ok: false; readonly reason: "INVALID_DISCOUNT" | "NEGATIVE_DISCOUNT" | "MONEY_OUT_OF_RANGE" };

export type PosLinePreview =
  | {
    readonly ok: true;
    readonly lineKey: string;
    readonly quantity: bigint;
    readonly baseUnitPrice: MoneySnapshot;
    readonly discountPerUnit: MoneySnapshot;
    readonly finalUnitPrice: MoneySnapshot;
    readonly lineTotal: MoneySnapshot;
  }
  | {
    readonly ok: false;
    readonly lineKey: string;
    readonly reason: "PRICE_NOT_CONFIGURED" | "INVALID_QUANTITY" | "INVALID_DISCOUNT" | "DISCOUNT_TOO_LARGE" | "INVALID_CURRENCY" | "MONEY_OUT_OF_RANGE";
  };

export interface PosCartPreview {
  readonly lines: readonly PosLinePreview[];
  readonly total: MoneySnapshot;
  readonly isValid: boolean;
}

function money(minorUnits: bigint): MoneySnapshot {
  return { minorUnits: minorUnits.toString(), currency: V1_OPERATING_CURRENCY };
}

function snapshotMinorUnits(snapshot: MoneySnapshot | null): bigint | null {
  if (!snapshot || snapshot.currency !== V1_OPERATING_CURRENCY || !/^-?\d+$/u.test(snapshot.minorUnits)) return null;
  try {
    return BigInt(snapshot.minorUnits);
  } catch {
    return null;
  }
}

export function typedPosLineIdentity(targetType: PosTargetType, targetId: string): string {
  return `${targetType}:${targetId}`;
}

export function priceForTier(item: PosSellableViewModel, tier: PosPriceTier): MoneySnapshot | null {
  return tier === "RETAIL" ? item.retailPrice : item.technicianPrice;
}

export function defaultPosPriceTier(item: PosSellableViewModel): PosPriceTier | null {
  if (item.retailPrice) return "RETAIL";
  if (item.technicianPrice) return "TECHNICIAN";
  return null;
}

export function createPosCartLine(item: PosSellableViewModel): PosCartLine {
  const tier = defaultPosPriceTier(item) ?? "RETAIL";
  return {
    key: typedPosLineIdentity(item.targetType, item.id),
    targetType: item.targetType,
    targetId: item.id,
    item,
    quantity: "1",
    selectedPriceTier: tier,
    expectedBaseUnitPrice: priceForTier(item, tier),
    manualDiscountInput: "",
  };
}

export function addPosCartItem(
  cart: readonly PosCartLine[],
  item: PosSellableViewModel,
): readonly PosCartLine[] {
  const key = typedPosLineIdentity(item.targetType, item.id);
  const current = cart.find((line) => line.key === key);
  if (!current) return [...cart, createPosCartLine(item)];
  const quantity = parsePosQuantity(current.quantity);
  const available = parsePosQuantity(item.availableQuantity);
  if (!quantity.ok || !available.ok || quantity.value >= available.value || quantity.value >= MAX_SIGNED_64) return cart;
  return cart.map((line) => line.key === key ? { ...line, item, quantity: (quantity.value + BigInt(1)).toString() } : line);
}

export function updatePosCartLineQuantity(
  cart: readonly PosCartLine[],
  key: string,
  quantity: string,
): readonly PosCartLine[] {
  return cart.map((line) => line.key === key ? { ...line, quantity } : line);
}

export function removePosCartLine(cart: readonly PosCartLine[], key: string): readonly PosCartLine[] {
  return cart.filter((line) => line.key !== key);
}

export function setPosCartLineTier(
  cart: readonly PosCartLine[],
  key: string,
  tier: PosPriceTier,
): readonly PosCartLine[] {
  return cart.map((line) => {
    if (line.key !== key) return line;
    const price = priceForTier(line.item, tier);
    return price ? { ...line, selectedPriceTier: tier, expectedBaseUnitPrice: price } : line;
  });
}

export function syncPosCartItems(
  cart: readonly PosCartLine[],
  items: readonly PosSellableViewModel[],
): readonly PosCartLine[] {
  const latest = new Map(items.map((item) => [typedPosLineIdentity(item.targetType, item.id), item]));
  return cart.map((line) => ({ ...line, item: latest.get(line.key) ?? line.item }));
}

/** Reuses one checkout identity for retries until a new operation is started. */
export function getPosCheckoutAttemptKey(previousKey: string | null, startNew = false): string {
  if (previousKey && !startNew) return previousKey;
  return globalThis.crypto.randomUUID();
}

export function cartAfterPosCheckout(
  cart: readonly PosCartLine[],
  status: "SUCCESS" | "ERROR",
): readonly PosCartLine[] {
  return status === "SUCCESS" ? [] : cart;
}

export function parsePosQuantity(rawValue: string): PosQuantityParseResult {
  const value = rawValue.trim();
  if (!/^[1-9]\d*$/u.test(value)) return { ok: false, reason: "INVALID_QUANTITY" };
  try {
    const parsed = BigInt(value);
    return parsed <= MAX_SIGNED_64
      ? { ok: true, value: parsed }
      : { ok: false, reason: "INVALID_QUANTITY" };
  } catch {
    return { ok: false, reason: "INVALID_QUANTITY" };
  }
}

export function parsePosMoneyInput(rawValue: string, allowEmpty = true): PosMoneyParseResult {
  const value = rawValue.trim();
  if (allowEmpty && value === "") return { ok: true, value: ZERO };
  const parsed = parseDecimalMoney(value, PHP_DEFINITION);
  if (!parsed.ok) return { ok: false, reason: parsed.error.code === "MONEY_OUT_OF_RANGE" ? "MONEY_OUT_OF_RANGE" : "INVALID_DISCOUNT" };
  if (parsed.value.isNegative()) return { ok: false, reason: "NEGATIVE_DISCOUNT" };
  return { ok: true, value: parsed.value.minorUnits };
}

export function calculateLinePreview(line: PosCartLine): PosLinePreview {
  const baseMinor = snapshotMinorUnits(line.expectedBaseUnitPrice);
  if (baseMinor === null || baseMinor < ZERO) {
    return { ok: false, lineKey: line.key, reason: line.expectedBaseUnitPrice ? "INVALID_CURRENCY" : "PRICE_NOT_CONFIGURED" };
  }
  const quantity = parsePosQuantity(line.quantity);
  if (!quantity.ok) return { ok: false, lineKey: line.key, reason: "INVALID_QUANTITY" };
  const discount = parsePosMoneyInput(line.manualDiscountInput);
  if (!discount.ok) return { ok: false, lineKey: line.key, reason: "INVALID_DISCOUNT" };
  if (discount.value > baseMinor) return { ok: false, lineKey: line.key, reason: "DISCOUNT_TOO_LARGE" };
  const finalMinor = baseMinor - discount.value;
  const lineTotalMinor = finalMinor * quantity.value;
  if (lineTotalMinor > MAX_SIGNED_64) return { ok: false, lineKey: line.key, reason: "MONEY_OUT_OF_RANGE" };
  return {
    ok: true,
    lineKey: line.key,
    quantity: quantity.value,
    baseUnitPrice: money(baseMinor),
    discountPerUnit: money(discount.value),
    finalUnitPrice: money(finalMinor),
    lineTotal: money(lineTotalMinor),
  };
}

export function calculatePosCartPreview(lines: readonly PosCartLine[]): PosCartPreview {
  const previews = lines.map((line) => calculateLinePreview(line));
  if (previews.some((preview) => !preview.ok)) {
    return { lines: previews, total: money(ZERO), isValid: false };
  }
  const totalMinor = previews.reduce((sum, preview) => sum + (preview.ok ? BigInt(preview.lineTotal.minorUnits) : ZERO), ZERO);
  return {
    lines: previews,
    total: money(totalMinor),
    isValid: totalMinor <= MAX_SIGNED_64,
  };
}

export type CashChangeResult =
  | { readonly status: "MISSING"; readonly change: MoneySnapshot; readonly tendered: MoneySnapshot | null }
  | { readonly status: "INVALID"; readonly change: MoneySnapshot; readonly tendered: MoneySnapshot | null }
  | { readonly status: "INSUFFICIENT"; readonly change: MoneySnapshot; readonly tendered: MoneySnapshot }
  | { readonly status: "READY"; readonly change: MoneySnapshot; readonly tendered: MoneySnapshot };

export function calculateCashChange(total: MoneySnapshot, rawTendered: string): CashChangeResult {
  const totalMinor = snapshotMinorUnits(total);
  if (totalMinor === null || totalMinor < ZERO) return { status: "INVALID", change: money(ZERO), tendered: null };
  if (rawTendered.trim() === "") return { status: "MISSING", change: money(ZERO), tendered: null };
  const tendered = parsePosMoneyInput(rawTendered, false);
  if (!tendered.ok) return { status: "INVALID", change: money(ZERO), tendered: null };
  const change = tendered.value - totalMinor;
  if (change < ZERO) return { status: "INSUFFICIENT", change: money(ZERO), tendered: money(tendered.value) };
  return { status: "READY", change: money(change), tendered: money(tendered.value) };
}

export function paymentAmountForTotal(total: MoneySnapshot): MoneySnapshot {
  return { minorUnits: total.minorUnits, currency: total.currency };
}

export function formatPosMoney(value: MoneySnapshot | null): string {
  const minorUnits = snapshotMinorUnits(value);
  if (minorUnits === null || !value) return "Not set";
  const negative = minorUnits < ZERO;
  const absolute = negative ? -minorUnits : minorUnits;
  const whole = absolute / BigInt(100);
  const fraction = (absolute % BigInt(100)).toString().padStart(2, "0");
  const wholeLabel = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(whole);
  return `${negative ? "-" : ""}PHP ${wholeLabel}.${fraction}`;
}

export function formatPosQuantity(value: string | bigint): string {
  try {
    const parsed = typeof value === "bigint" ? value : BigInt(value);
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(parsed);
  } catch {
    return "—";
  }
}

export function posPaymentMethodLabel(method: "CASH" | "GCASH" | "MAYA" | "BANK_TRANSFER" | "CARD"): string {
  if (method === "GCASH") return "GCash";
  if (method === "MAYA") return "Maya";
  if (method === "BANK_TRANSFER") return "Bank transfer";
  if (method === "CASH") return "Cash";
  return "Card";
}

export function posPriceTierLabel(tier: PosPriceTier): string {
  return tier === "RETAIL" ? "Retail" : "Technician";
}

export interface PosCheckoutErrorPresentation {
  readonly title: string;
  readonly message: string;
  readonly refreshRecommended: boolean;
  readonly requiresReview: boolean;
  readonly canRetrySameAttempt: boolean;
}

const ITEM_UNAVAILABLE: PosCheckoutErrorPresentation = {
  title: "Item unavailable",
  message: "An item in this sale is no longer active or available. The sale was not confirmed. Review or remove it from the cart.",
  refreshRecommended: true,
  requiresReview: true,
  canRetrySameAttempt: false,
};

const PAYMENT_INCOMPLETE: PosCheckoutErrorPresentation = {
  title: "Payment is incomplete",
  message: "The applied payment did not cover the sale total. The sale was not confirmed.",
  refreshRecommended: false,
  requiresReview: true,
  canRetrySameAttempt: false,
};

const SALE_UNCONFIRMED_DEFAULT: PosCheckoutErrorPresentation = {
  title: "Sale was not confirmed",
  message: "The sale could not be confirmed. Your cart is unchanged; review it before trying again.",
  refreshRecommended: false,
  requiresReview: true,
  canRetrySameAttempt: false,
};

const POS_CHECKOUT_ERROR_PRESENTATIONS = {
  UNAUTHENTICATED: {
    title: "Sign-in required",
    message: "Your session is no longer authenticated. Sign in and review the cart before trying again.",
    refreshRecommended: false,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  NOT_AUTHORIZED: {
    title: "Permission required",
    message: "Your current membership cannot complete this physical sale. The sale was not confirmed.",
    refreshRecommended: false,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  INVALID_QUANTITY: {
    title: "Review quantity",
    message: "Every line needs a positive whole quantity within the supported range. The sale was not confirmed.",
    refreshRecommended: false,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  INVALID_CURRENCY: {
    title: "Currency configuration error",
    message: "The sale uses an unsupported currency configuration. The sale was not confirmed.",
    refreshRecommended: false,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  EMPTY_SALE: SALE_UNCONFIRMED_DEFAULT,
  TARGET_NOT_FOUND: ITEM_UNAVAILABLE,
  TARGET_INACTIVE: ITEM_UNAVAILABLE,
  PRICE_NOT_CONFIGURED: {
    title: "Price not configured",
    message: "The selected price tier is not configured for one of the items. The sale was not confirmed.",
    refreshRecommended: true,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  PRICE_CHANGED: {
    title: "Price changed",
    message: "A current item price changed while this sale was being prepared. The sale was not confirmed. Review the updated line price before trying again.",
    refreshRecommended: true,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  MANUAL_DISCOUNT_NOT_AUTHORIZED: {
    title: "Discount not permitted",
    message: "Your role cannot apply a manual line discount. The sale was not confirmed.",
    refreshRecommended: false,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  INVALID_MANUAL_DISCOUNT: {
    title: "Review discount",
    message: "Enter a nonnegative fixed PHP discount that does not exceed the selected base price. The sale was not confirmed.",
    refreshRecommended: false,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  INVALID_PAYMENT_METHOD: SALE_UNCONFIRMED_DEFAULT,
  PAYMENT_REQUIRED: PAYMENT_INCOMPLETE,
  INSUFFICIENT_PAYMENT: PAYMENT_INCOMPLETE,
  OVERPAYMENT_NOT_SUPPORTED: {
    title: "Payment amount is invalid",
    message: "The applied payment must equal the current checkout total. The sale was not confirmed.",
    refreshRecommended: false,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  ZERO_TOTAL_SALE_UNSUPPORTED: {
    title: "Sale total must be positive",
    message: "A zero-total physical sale is not supported in this checkout flow. The sale was not confirmed.",
    refreshRecommended: false,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  INSUFFICIENT_AVAILABLE: {
    title: "Available stock changed",
    message: "Available stock changed before checkout. The sale was not confirmed. Review requested quantities against the latest Available values.",
    refreshRecommended: true,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  IDEMPOTENCY_CONFLICT: {
    title: "Checkout attempt needs review",
    message: "This checkout key was already used with different sale details. Start a new checkout attempt before trying again.",
    refreshRecommended: false,
    requiresReview: true,
    canRetrySameAttempt: false,
  },
  INVALID_STATE: SALE_UNCONFIRMED_DEFAULT,
  PERSISTENCE_FAILED: {
    title: "Sale was not confirmed",
    message: "The sale could not be confirmed. Your cart is unchanged; you can safely review it and try again.",
    refreshRecommended: false,
    requiresReview: false,
    canRetrySameAttempt: true,
  },
  UNKNOWN: SALE_UNCONFIRMED_DEFAULT,
} satisfies Readonly<Record<PosCheckoutErrorCode, PosCheckoutErrorPresentation>>;

export function presentPosCheckoutError(code: PosCheckoutErrorCode): PosCheckoutErrorPresentation {
  return POS_CHECKOUT_ERROR_PRESENTATIONS[code] ?? SALE_UNCONFIRMED_DEFAULT;
}
