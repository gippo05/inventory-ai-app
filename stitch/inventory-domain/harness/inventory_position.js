const stitch = require("stitch");
const { Borrow, New, Range } = stitch;
const { InventoryPosition } = require("inventory-commerce-core/modules/inventory/domain/inventory-position");
const { asBusinessId, asLocationId } = require("inventory-commerce-core/shared/primitives/identifiers");
const { asProductId } = require("inventory-commerce-core/modules/catalog/domain/identifiers");

const Pos = stitch.object("InventoryPos");

const IDENTITY = {
  businessId: asBusinessId("00000000-0000-4000-8000-000000000001"),
  locationId: asLocationId("00000000-0000-4000-8000-000000000002"),
  productId: asProductId("00000000-0000-4000-8000-000000000003"),
};

function assertInvariants(box) {
  const snap = box.pos.snapshot;
  stitch.check(snap.onHandQuantity >= 0n, "onHand must remain non-negative");
  stitch.check(snap.reservedQuantity >= 0n, "reserved must remain non-negative");
  stitch.check(snap.reservedQuantity <= snap.onHandQuantity, "reserved must not exceed onHand");
  stitch.check(snap.availableQuantity === snap.onHandQuantity - snap.reservedQuantity, "available equals onHand minus reserved");
}

function applyTransition(box, result) {
  const before = box.pos.snapshot;
  if (result.ok) {
    box.pos = result.value;
  } else {
    const after = box.pos.snapshot;
    stitch.check(
      after.onHandQuantity === before.onHandQuantity && after.reservedQuantity === before.reservedQuantity,
      "rejected transition must not mutate position",
    );
  }
  assertInvariants(box);
}

stitch.endpoint("create_empty", {}, New(Pos), () => {
  const box = { pos: InventoryPosition.createEmpty(IDENTITY) };
  assertInvariants(box);
  return box;
});

stitch.endpoint("receive_physical", { box: Borrow(Pos), qty: Range(1, 50) }, null, ({ box, qty }) => {
  applyTransition(box, box.pos.receivePhysical(BigInt(qty)));
});

stitch.endpoint("reserve", { box: Borrow(Pos), qty: Range(1, 50) }, null, ({ box, qty }) => {
  applyTransition(box, box.pos.reserve(BigInt(qty)));
});

stitch.endpoint("release_reservation", { box: Borrow(Pos), qty: Range(1, 50) }, null, ({ box, qty }) => {
  applyTransition(box, box.pos.releaseReservation(BigInt(qty)));
});

stitch.endpoint("consume_reserved", { box: Borrow(Pos), qty: Range(1, 50) }, null, ({ box, qty }) => {
  applyTransition(box, box.pos.consumeReserved(BigInt(qty)));
});

stitch.endpoint("fulfill_available", { box: Borrow(Pos), qty: Range(1, 50) }, null, ({ box, qty }) => {
  applyTransition(box, box.pos.fulfillAvailable(BigInt(qty)));
});

stitch.endpoint("adjust_gain", { box: Borrow(Pos), qty: Range(1, 50) }, null, ({ box, qty }) => {
  applyTransition(box, box.pos.adjustGain(BigInt(qty)));
});

stitch.endpoint("adjust_loss", { box: Borrow(Pos), qty: Range(1, 50) }, null, ({ box, qty }) => {
  applyTransition(box, box.pos.adjustLoss(BigInt(qty)));
});
