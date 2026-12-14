import { describe, expect, it } from "vitest";

import {
  assertHistoricalBundleComponents,
  assertInspection,
  assertRefundAmount,
  assertReturnQuantity,
  deriveRefundState,
  expandHistoricalBundleComponents,
  HISTORICAL_BUNDLE_SOURCES,
  REFUND_REQUEST_STATUSES,
  RETURN_ITEM_STATES,
  RETURN_TARGET_TYPES,
  ReturnWorkflowError,
} from "../../src/modules/sales";
import { Money } from "../../src/shared/primitives/money";

const php = (minorUnits: number | string | bigint) => Money.fromMinorUnits(BigInt(minorUnits), "PHP");

describe("Sprint 4A Return and Refund domain foundation", () => {
  it("freezes lifecycle, status, target, and historical-source vocabularies", () => {
    expect(RETURN_ITEM_STATES).toEqual(["RECORDED", "RECEIVED", "INSPECTED"]);
    expect(REFUND_REQUEST_STATUSES).toEqual(["PENDING", "APPROVED", "REJECTED"]);
    expect(RETURN_TARGET_TYPES).toEqual(["PRODUCT", "BUNDLE"]);
    expect(HISTORICAL_BUNDLE_SOURCES).toEqual(["ORDER_ITEM_SNAPSHOT", "LEGACY_SALE_MOVEMENTS"]);
  });

  it("requires positive whole Return quantities and enforces aggregate capacity", () => {
    expect(() => assertReturnQuantity(BigInt(2), BigInt(5), BigInt(2))).not.toThrow();
    expect(() => assertReturnQuantity(BigInt(0), BigInt(5), BigInt(0)))
      .toThrowError(new ReturnWorkflowError("INVALID_QUANTITY"));
    expect(() => assertReturnQuantity(BigInt(4), BigInt(5), BigInt(2)))
      .toThrowError(new ReturnWorkflowError("OVER_RETURN"));
  });

  it("permits mixed inspection only when it accounts for every received unit", () => {
    expect(() => assertInspection("RECEIVED", BigInt(3), BigInt(2), BigInt(1))).not.toThrow();
    expect(() => assertInspection("RECORDED", BigInt(3), BigInt(3), BigInt(0)))
      .toThrowError(new ReturnWorkflowError("INVALID_STATE"));
    expect(() => assertInspection("RECEIVED", BigInt(3), BigInt(1), BigInt(1)))
      .toThrowError(new ReturnWorkflowError("INVALID_QUANTITY"));
  });

  it("validates immutable historical Bundle component snapshots", () => {
    expect(() => assertHistoricalBundleComponents([
      { productId: "product-a", requiredQuantity: "2" },
      { productId: "product-b", requiredQuantity: "1" },
    ])).not.toThrow();
    expect(() => assertHistoricalBundleComponents([
      { productId: "product-a", requiredQuantity: "2" },
      { productId: "product-a", requiredQuantity: "1" },
    ])).toThrowError(new ReturnWorkflowError("INVALID_STATE"));
  });

  it("expands whole historical Bundle units deterministically and fails before bigint overflow", () => {
    expect(expandHistoricalBundleComponents([
      { productId: "product-z", requiredQuantity: "1" },
      { productId: "product-a", requiredQuantity: "2" },
    ], BigInt(3))).toEqual([
      { productId: "product-a", quantity: BigInt(6) },
      { productId: "product-z", quantity: BigInt(3) },
    ]);
    expect(() => expandHistoricalBundleComponents([
      { productId: "product-a", requiredQuantity: "9223372036854775807" },
    ], BigInt(2))).toThrowError(new ReturnWorkflowError("INVALID_QUANTITY"));
  });

  it("uses positive exact PHP minor units for refunds and never makes net paid negative", () => {
    const derived = deriveRefundState(php(1000), [php(200)]);
    expect(derived.refundedAmount).toEqual(php(200));
    expect(derived.netPaidAmount).toEqual(php(800));
    expect(derived.refundableAmount).toEqual(php(800));
    expect(derived.refundStatus).toBe("PARTIALLY_REFUNDED");

    expect(() => assertRefundAmount(php(0), php(1000)))
      .toThrowError(new ReturnWorkflowError("INVALID_REFUND_AMOUNT"));
    expect(() => assertRefundAmount(Money.fromMinorUnits(BigInt(1), "USD"), php(1000)))
      .toThrowError(new ReturnWorkflowError("INVALID_REFUND_AMOUNT"));
    expect(() => assertRefundAmount(php(1001), php(1000)))
      .toThrowError(new ReturnWorkflowError("REFUND_EXCEEDS_REFUNDABLE"));
  });
});
