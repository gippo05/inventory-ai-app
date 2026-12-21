import { describe, expect, it } from "vitest";

import {
  calculateOrderItemSnapshot,
  derivePaymentState,
  SalesDomainError,
  sumOrderItems,
} from "../../src/modules/sales";
import { Money, MoneyOutOfRangeError } from "../../src/shared/primitives/money";

const php = (minor: number | string) => Money.fromMinorUnits(BigInt(minor), "PHP");

describe("Sales domain", () => {
  it("creates exact Retail and Technician historical line snapshots", () => {
    const retail = calculateOrderItemSnapshot({
      targetType: "PRODUCT",
      targetId: "product-1",
      nameSnapshot: "Product",
      skuSnapshot: "SKU-1",
      quantity: BigInt(3),
      selectedPriceTier: "RETAIL",
      baseUnitPrice: php(1000),
      unitCostSnapshot: php(700),
    });
    const technician = calculateOrderItemSnapshot({
      targetType: "PRODUCT",
      targetId: "product-1",
      nameSnapshot: "Product",
      skuSnapshot: "SKU-1",
      quantity: BigInt(2),
      selectedPriceTier: "TECHNICIAN",
      baseUnitPrice: php(800),
      manualDiscountPerUnit: php(50),
      unitCostSnapshot: php(700),
    });

    expect(retail.lineTotal).toEqual(php(3000));
    expect(technician.finalUnitPrice).toEqual(php(750));
    expect(technician.lineTotal).toEqual(php(1500));
    expect(sumOrderItems([retail, technician])).toEqual(php(4500));
  });

  it("allows a discount equal to base price but rejects a larger discount", () => {
    expect(calculateOrderItemSnapshot({
      targetType: "PRODUCT",
      targetId: "product-1",
      nameSnapshot: "Product",
      skuSnapshot: "SKU-1",
      quantity: BigInt(1),
      selectedPriceTier: "RETAIL",
      baseUnitPrice: php(500),
      manualDiscountPerUnit: php(500),
      unitCostSnapshot: null,
    }).lineTotal).toEqual(php(0));

    expect(() => calculateOrderItemSnapshot({
      targetType: "PRODUCT",
      targetId: "product-1",
      nameSnapshot: "Product",
      skuSnapshot: "SKU-1",
      quantity: BigInt(1),
      selectedPriceTier: "RETAIL",
      baseUnitPrice: php(500),
      manualDiscountPerUnit: php(501),
      unitCostSnapshot: null,
    })).toThrowError(new SalesDomainError("INVALID_MANUAL_DISCOUNT"));
  });

  it("derives payment status without persisting derived balance fields", () => {
    expect(derivePaymentState(php(1000), [])).toMatchObject({
      paidAmount: php(0),
      outstandingAmount: php(1000),
      paymentStatus: "UNPAID",
    });
    expect(derivePaymentState(php(1000), [{ method: "CASH", amount: php(400), externalReference: null }])).toMatchObject({
      paidAmount: php(400),
      outstandingAmount: php(600),
      paymentStatus: "PARTIALLY_PAID",
    });
    expect(derivePaymentState(php(1000), [{ method: "GCASH", amount: php(1000), externalReference: null }])).toMatchObject({
      paidAmount: php(1000),
      outstandingAmount: php(0),
      paymentStatus: "PAID",
    });
    expect(() => derivePaymentState(php(1000), [{ method: "CARD", amount: php(1001), externalReference: null }]))
      .toThrowError(new SalesDomainError("OVERPAYMENT_NOT_SUPPORTED"));
  });

  it("protects exact bigint multiplication and operating currency", () => {
    expect(() => calculateOrderItemSnapshot({
      targetType: "PRODUCT",
      targetId: "product-1",
      nameSnapshot: "Product",
      skuSnapshot: "SKU-1",
      quantity: BigInt(2),
      selectedPriceTier: "RETAIL",
      baseUnitPrice: php("9223372036854775807"),
      unitCostSnapshot: null,
    })).toThrow(MoneyOutOfRangeError);

    expect(() => calculateOrderItemSnapshot({
      targetType: "PRODUCT",
      targetId: "product-1",
      nameSnapshot: "Product",
      skuSnapshot: "SKU-1",
      quantity: BigInt(1),
      selectedPriceTier: "RETAIL",
      baseUnitPrice: Money.fromMinorUnits(BigInt(100), "USD"),
      unitCostSnapshot: null,
    })).toThrowError(new SalesDomainError("INVALID_CURRENCY"));
  });
});
