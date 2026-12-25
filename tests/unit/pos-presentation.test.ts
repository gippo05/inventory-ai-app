import { describe, expect, it } from "vitest";

import {
  addPosCartItem,
  calculateCashChange,
  calculateLinePreview,
  cartAfterPosCheckout,
  createPosCartLine,
  defaultPosPriceTier,
  formatPosMoney,
  getPosCheckoutAttemptKey,
  paymentAmountForTotal,
  presentPosCheckoutError,
  setPosCartLineTier,
  typedPosLineIdentity,
  updatePosCartLineQuantity,
  removePosCartLine,
  type PosLinePreview,
} from "../../src/app/presentation/pos/pos-presentation";
import type { PosSellableViewModel } from "../../src/app/presentation/pos/pos-view-model";
import { V1_OPERATING_CURRENCY, type MoneySnapshot } from "../../src/shared/primitives/money";

function price(minorUnits: number | string): MoneySnapshot {
  return { minorUnits: String(minorUnits), currency: V1_OPERATING_CURRENCY };
}

function assertOkLinePreview(preview: PosLinePreview): Extract<PosLinePreview, { ok: true }> {
  if (!preview.ok) throw new Error("Expected ok preview");
  return preview;
}

function item(overrides: Partial<PosSellableViewModel> = {}): PosSellableViewModel {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    targetType: "PRODUCT",
    name: "Battery",
    sku: "BAT-001",
    retailPrice: price(1000),
    technicianPrice: price(800),
    availableQuantity: "5",
    hasImage: false,
    ...overrides,
  };
}

describe("POS presentation behavior", () => {
  it("uses typed Product/Bundle line identity even when ids collide", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(typedPosLineIdentity("PRODUCT", id)).toBe(`PRODUCT:${id}`);
    expect(typedPosLineIdentity("BUNDLE", id)).toBe(`BUNDLE:${id}`);
    expect(typedPosLineIdentity("PRODUCT", id)).not.toBe(typedPosLineIdentity("BUNDLE", id));
  });

  it("defaults to Retail, updates quantity, and removes a line", () => {
    const product = item();
    expect(defaultPosPriceTier(product)).toBe("RETAIL");
    const first = addPosCartItem([], product);
    const second = addPosCartItem(first, product);
    expect(second[0]?.quantity).toBe("2");
    const updated = updatePosCartLineQuantity(second, second[0]!.key, "4");
    expect(updated[0]?.quantity).toBe("4");
    expect(removePosCartLine(updated, updated[0]!.key)).toEqual([]);
  });

  it("selects Technician explicitly and disables an unconfigured tier", () => {
    const product = item();
    const line = createPosCartLine(product);
    const technician = setPosCartLineTier([line], line.key, "TECHNICIAN")[0]!;
    expect(technician.selectedPriceTier).toBe("TECHNICIAN");
    expect(technician.expectedBaseUnitPrice).toEqual(price(800));

    const noTechnician = item({ technicianPrice: null });
    expect(defaultPosPriceTier(noTechnician)).toBe("RETAIL");
    const unchanged = setPosCartLineTier([createPosCartLine(noTechnician)], line.key, "TECHNICIAN");
    expect(unchanged[0]?.selectedPriceTier).toBe("RETAIL");
    expect(unchanged[0]?.expectedBaseUnitPrice).toEqual(price(1000));
  });

  it("calculates fixed-PHP discount previews with exact minor-unit arithmetic", () => {
    const line = {
      ...createPosCartLine(item({ retailPrice: price(1234) })),
      quantity: "3",
      manualDiscountInput: "0.10",
    };
    const preview = calculateLinePreview(line);
    expect(preview).toMatchObject({
      ok: true,
      baseUnitPrice: price(1234),
      discountPerUnit: price(10),
      finalUnitPrice: price(1224),
      lineTotal: price(3672),
    });
    const okPreview = assertOkLinePreview(preview);
    expect(formatPosMoney(okPreview.lineTotal)).toBe("PHP 36.72");
  });

  it("calculates cash tender and change without sending tender as payment", () => {
    const total = price(85000);
    expect(calculateCashChange(total, "1000")).toMatchObject({ status: "READY", change: price(15000), tendered: price(100000) });
    expect(calculateCashChange(total, "800")).toMatchObject({ status: "INSUFFICIENT" });
    expect(calculateCashChange(total, "1e3")).toMatchObject({ status: "INVALID" });
    expect(paymentAmountForTotal(total)).toEqual(total);
  });

  it("retains an idempotency key for the same retry and replaces it for a new attempt", () => {
    const original = "attempt-1";
    expect(getPosCheckoutAttemptKey(original)).toBe(original);
    expect(getPosCheckoutAttemptKey(null)).toMatch(/^[0-9a-f-]{36}$/iu);
    expect(getPosCheckoutAttemptKey(original, true)).not.toBe(original);
  });

  it("requires review after stale price or stock errors and keeps failed carts", () => {
    expect(presentPosCheckoutError("PRICE_CHANGED")).toMatchObject({ refreshRecommended: true, requiresReview: true, canRetrySameAttempt: false });
    expect(presentPosCheckoutError("INSUFFICIENT_AVAILABLE")).toMatchObject({ refreshRecommended: true, requiresReview: true });

    const cart = [createPosCartLine(item())];
    expect(cartAfterPosCheckout(cart, "ERROR")).toEqual(cart);
    expect(cartAfterPosCheckout(cart, "SUCCESS")).toEqual([]);
  });
});
