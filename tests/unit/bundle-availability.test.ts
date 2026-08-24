import { describe, expect, it } from "vitest";

import { asProductId, calculateBundleAvailability } from "../../src/modules/catalog";

const a = asProductId("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
const b = asProductId("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");

describe("calculateBundleAvailability", () => {
  it("uses exact floor division and the limiting component independent of order", () => {
    const availability = new Map([[a, BigInt(10)], [b, BigInt(8)]]);
    const forward = calculateBundleAvailability([
      { productId: a, requiredQuantity: BigInt(3) },
      { productId: b, requiredQuantity: BigInt(2) },
    ], availability);
    const reverse = calculateBundleAvailability([
      { productId: b, requiredQuantity: BigInt(2) },
      { productId: a, requiredQuantity: BigInt(3) },
    ], availability);
    expect(forward).toEqual({ ok: true, value: BigInt(3) });
    expect(reverse).toEqual(forward);
  });

  it("returns zero for known zero availability and ignores unrelated inputs", () => {
    const extra = asProductId("cccccccc-cccc-cccc-cccc-cccccccccccc");
    expect(calculateBundleAvailability(
      [{ productId: a, requiredQuantity: BigInt(1) }],
      new Map([[a, BigInt(0)], [extra, BigInt(999)]]),
    )).toEqual({ ok: true, value: BigInt(0) });
  });

  it("rejects empty, invalid, duplicate, missing, and negative inputs", () => {
    expect(calculateBundleAvailability([], new Map())).toEqual({ ok: false, error: { code: "EMPTY_BUNDLE" } });
    expect(calculateBundleAvailability([{ productId: a, requiredQuantity: BigInt(0) }], new Map([[a, BigInt(1)]]))).toMatchObject({ ok: false, error: { code: "INVALID_REQUIRED_QUANTITY" } });
    expect(calculateBundleAvailability([
      { productId: a, requiredQuantity: BigInt(1) },
      { productId: a, requiredQuantity: BigInt(2) },
    ], new Map([[a, BigInt(3)]]))).toEqual({ ok: false, error: { code: "DUPLICATE_COMPONENT", productId: a } });
    expect(calculateBundleAvailability([{ productId: a, requiredQuantity: BigInt(1) }], new Map())).toEqual({ ok: false, error: { code: "MISSING_COMPONENT_AVAILABILITY", productId: a } });
    expect(calculateBundleAvailability([{ productId: a, requiredQuantity: BigInt(1) }], new Map([[a, BigInt(-1)]]))).toMatchObject({ ok: false, error: { code: "INVALID_AVAILABLE_QUANTITY" } });
  });
});
