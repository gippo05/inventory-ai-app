import { describe, expect, it } from "vitest";
import { gen, property } from "@anomaly/tear/pbt";
import { asBusinessId, asLocationId } from "../../src/shared/primitives/identifiers";
import { Money, V1_OPERATING_CURRENCY } from "../../src/shared/primitives/money";
import { asProductId } from "../../src/modules/catalog/domain/identifiers";
import { InventoryPosition } from "../../src/modules/inventory/domain/inventory-position";

type StockOp =
  | { readonly kind: "receive"; readonly qty: bigint }
  | { readonly kind: "reserve"; readonly qty: bigint }
  | { readonly kind: "release"; readonly qty: bigint }
  | { readonly kind: "consume"; readonly qty: bigint }
  | { readonly kind: "fulfill"; readonly qty: bigint }
  | { readonly kind: "gain"; readonly qty: bigint }
  | { readonly kind: "loss"; readonly qty: bigint };

const opGen = gen.record({
  kind: gen.constantFrom("receive", "reserve", "release", "consume", "fulfill", "gain", "loss"),
  qty: gen.int({ min: 1, max: 50 }).map(BigInt),
});

function applyOp(position: InventoryPosition, op: StockOp) {
  switch (op.kind) {
    case "receive": {
      return position.receivePhysical(op.qty);
    }
    case "reserve": {
      return position.reserve(op.qty);
    }
    case "release": {
      return position.releaseReservation(op.qty);
    }
    case "consume": {
      return position.consumeReserved(op.qty);
    }
    case "fulfill": {
      return position.fulfillAvailable(op.qty);
    }
    case "gain": {
      return position.adjustGain(op.qty);
    }
    case "loss": {
      return position.adjustLoss(op.qty);
    }
  }
}

function verifyStockSequence(ops: readonly StockOp[]): void {
  let current = InventoryPosition.createEmpty({
    businessId: asBusinessId("00000000-0000-4000-8000-000000000001"),
    locationId: asLocationId("00000000-0000-4000-8000-000000000002"),
    productId: asProductId("00000000-0000-4000-8000-000000000003"),
  });

  for (const op of ops) {
    const before = current.snapshot;
    const next = applyOp(current, op);
    current = next.ok ? next.value : current;
    const snap = current.snapshot;
    if (!next.ok && (snap.onHandQuantity !== before.onHandQuantity || snap.reservedQuantity !== before.reservedQuantity)) {
      throw new Error("Rejected transition mutated inventory state");
    }
    if (snap.onHandQuantity < BigInt(0) || snap.reservedQuantity < BigInt(0) || snap.reservedQuantity > snap.onHandQuantity) {
      throw new Error("Stock conservation invariant violated");
    }
    if (snap.availableQuantity !== snap.onHandQuantity - snap.reservedQuantity) {
      throw new Error("Derived available quantity diverged");
    }
  }
}

function verifyMoneyAdditiveLaw(leftMinor: number, rightMinor: number): void {
  const left = Money.fromMinorUnits(BigInt(leftMinor), V1_OPERATING_CURRENCY);
  const right = Money.fromMinorUnits(BigInt(rightMinor), V1_OPERATING_CURRENCY);
  const sum = left.plus(right);
  if (!sum.minus(right).equals(left) || !sum.equals(right.plus(left))) {
    throw new Error("PHP Money additive law violated");
  }
}

describe("Tear PBT domain qualification", () => {
  it("preserves exact PHP Money additive inverse across random minor units", async () => {
    const prop = property(
      gen.int({ min: -1_000_000, max: 1_000_000 }),
      gen.int({ min: -1_000_000, max: 1_000_000 }),
      verifyMoneyAdditiveLaw,
    );
    const report = await prop.run({ seed: 20261217, maxRuns: 200 });
    expect(report.status).toBe("passed");
  });

  it("preserves InventoryPosition stock conservation under arbitrary operation sequences", async () => {
    const prop = property(gen.array(opGen, { minLength: 1, maxLength: 30 }), verifyStockSequence);
    const report = await prop.run({ seed: 20261217, maxRuns: 200 });
    expect(report.status).toBe("passed");
  });
});
