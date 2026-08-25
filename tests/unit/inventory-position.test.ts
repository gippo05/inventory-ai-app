import { describe, expect, it } from "vitest";

import {
  InventoryPosition,
  type InventoryPositionIdentity,
} from "../../src/modules/inventory";
import { asBusinessId, asLocationId } from "../../src/shared/primitives/identifiers";
import { asProductId } from "../../src/modules/catalog";

const identity: InventoryPositionIdentity = {
  businessId: asBusinessId("00000000-0000-4000-8000-000000000001"),
  productId: asProductId("00000000-0000-4000-8000-000000000002"),
  locationId: asLocationId("00000000-0000-4000-8000-000000000003"),
};

const quantity = (value: number | string): bigint => BigInt(value);

function position(onHandQuantity: bigint, reservedQuantity: bigint) {
  const result = InventoryPosition.rehydrate({ ...identity, onHandQuantity, reservedQuantity });
  if (!result.ok) throw new Error(`Invalid test position: ${result.error.code}`);
  return result.value;
}

function next(result: ReturnType<InventoryPosition["receivePhysical"]>) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`Unexpected domain error: ${result.error.code}`);
  return result.value;
}

describe("InventoryPosition", () => {
  it("creates an empty position with derived Available", () => {
    expect(InventoryPosition.createEmpty(identity).snapshot).toEqual({
      ...identity,
      onHandQuantity: quantity(0),
      reservedQuantity: quantity(0),
      availableQuantity: quantity(0),
    });
  });

  it("receives and adjusts physical stock without changing Reserved", () => {
    const received = next(position(quantity(2), quantity(1)).receivePhysical(quantity(5)));
    expect(received.snapshot).toMatchObject({ onHandQuantity: quantity(7), reservedQuantity: quantity(1), availableQuantity: quantity(6) });

    const gained = next(received.adjustGain(quantity(3)));
    expect(gained.snapshot).toMatchObject({ onHandQuantity: quantity(10), reservedQuantity: quantity(1), availableQuantity: quantity(9) });
  });

  it("reserves and releases only available commitments", () => {
    const reserved = next(position(quantity(10), quantity(2)).reserve(quantity(3)));
    expect(reserved.snapshot).toMatchObject({ onHandQuantity: quantity(10), reservedQuantity: quantity(5), availableQuantity: quantity(5) });

    const released = next(reserved.releaseReservation(quantity(3)));
    expect(released.snapshot).toMatchObject({ onHandQuantity: quantity(10), reservedQuantity: quantity(2), availableQuantity: quantity(8) });
  });

  it("consumes physical stock and its reservation together while preserving Available", () => {
    const consumed = next(position(quantity(10), quantity(3)).consumeReserved(quantity(3)));
    expect(consumed.snapshot).toMatchObject({ onHandQuantity: quantity(7), reservedQuantity: quantity(0), availableQuantity: quantity(7) });
  });

  it("fulfills only Available stock and leaves Reserved unchanged", () => {
    const fulfilled = next(position(quantity(10), quantity(8)).fulfillAvailable(quantity(2)));
    expect(fulfilled.snapshot).toMatchObject({ onHandQuantity: quantity(8), reservedQuantity: quantity(8), availableQuantity: quantity(0) });

    const rejected = position(quantity(10), quantity(8)).fulfillAvailable(quantity(3));
    expect(rejected).toEqual({ ok: false, error: { code: "INSUFFICIENT_AVAILABLE", quantity: quantity(3) } });
  });

  it("rejects reservation, release, and consume violations without changing the original", () => {
    const original = position(quantity(10), quantity(2));
    const reservation = original.reserve(quantity(9));
    const release = original.releaseReservation(quantity(3));
    const consume = original.consumeReserved(quantity(3));

    expect(reservation).toEqual({ ok: false, error: { code: "INSUFFICIENT_AVAILABLE", quantity: quantity(9) } });
    expect(release).toEqual({ ok: false, error: { code: "INSUFFICIENT_RESERVED", quantity: quantity(3) } });
    expect(consume).toEqual({ ok: false, error: { code: "INSUFFICIENT_RESERVED", quantity: quantity(3) } });
    expect(original.snapshot).toMatchObject({ onHandQuantity: quantity(10), reservedQuantity: quantity(2), availableQuantity: quantity(8) });
  });

  it("rejects adjustment losses that would remove reserved stock", () => {
    const result = position(quantity(10), quantity(4)).adjustLoss(quantity(7));
    expect(result).toEqual({
      ok: false,
      error: { code: "ON_HAND_WOULD_FALL_BELOW_RESERVED", quantity: quantity(7) },
    });
  });

  it.each([quantity(0), quantity(-1)])("rejects non-positive mutation quantities: %s", (requestedQuantity) => {
    expect(position(quantity(1), quantity(0)).receivePhysical(requestedQuantity)).toEqual({
      ok: false,
      error: { code: "INVALID_QUANTITY", quantity: requestedQuantity },
    });
  });

  it("rejects quantities beyond the PostgreSQL bigint persistence range", () => {
    const maximum = position(quantity(0), quantity(0)).receivePhysical(quantity("9223372036854775807"));
    expect(maximum.ok).toBe(true);

    const overflow = next(maximum).receivePhysical(quantity(1));
    expect(overflow).toEqual({
      ok: false,
      error: { code: "QUANTITY_OVERFLOW", quantity: quantity(1) },
    });
  });

  it("rejects invalid rehydrated state", () => {
    expect(InventoryPosition.rehydrate({ ...identity, onHandQuantity: quantity(-1), reservedQuantity: quantity(0) })).toEqual({
      ok: false,
      error: { code: "INVALID_REHYDRATED_STATE" },
    });
    expect(InventoryPosition.rehydrate({ ...identity, onHandQuantity: quantity(2), reservedQuantity: quantity(3) })).toEqual({
      ok: false,
      error: { code: "INVALID_REHYDRATED_STATE" },
    });
  });
});
