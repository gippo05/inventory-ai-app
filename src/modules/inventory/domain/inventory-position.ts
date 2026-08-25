import type { ProductId } from "../../catalog";
import type { BusinessId, LocationId } from "../../../shared/primitives/identifiers";
import { err, ok, type Result } from "../../../shared/primitives/result";

const ZERO = BigInt(0);
const MAX_PERSISTED_QUANTITY = BigInt("9223372036854775807");

export interface InventoryPositionIdentity {
  readonly businessId: BusinessId;
  readonly productId: ProductId;
  readonly locationId: LocationId;
}

/** State persisted by Infrastructure. Available is intentionally absent. */
export interface InventoryPositionState extends InventoryPositionIdentity {
  readonly onHandQuantity: bigint;
  readonly reservedQuantity: bigint;
}

export interface InventoryPositionSnapshot extends InventoryPositionState {
  readonly availableQuantity: bigint;
}

export type InventoryPositionError =
  | { readonly code: "INVALID_QUANTITY"; readonly quantity: bigint }
  | { readonly code: "QUANTITY_OVERFLOW"; readonly quantity: bigint }
  | { readonly code: "INVALID_REHYDRATED_STATE" }
  | { readonly code: "INSUFFICIENT_AVAILABLE"; readonly quantity: bigint }
  | { readonly code: "INSUFFICIENT_RESERVED"; readonly quantity: bigint }
  | { readonly code: "INSUFFICIENT_ON_HAND"; readonly quantity: bigint }
  | { readonly code: "ON_HAND_WOULD_FALL_BELOW_RESERVED"; readonly quantity: bigint };

export type InventoryPositionTransition = Result<InventoryPosition, InventoryPositionError>;

/**
 * Domain model for one Product at one Location.
 *
 * The entity is immutable to callers. Every business transition returns a new
 * validated entity; persistence and concurrency remain application concerns.
 */
export class InventoryPosition {
  private constructor(private readonly state: InventoryPositionState) {}

  static createEmpty(identity: InventoryPositionIdentity): InventoryPosition {
    return new InventoryPosition(Object.freeze({
      ...identity,
      onHandQuantity: ZERO,
      reservedQuantity: ZERO,
    }));
  }

  static rehydrate(state: InventoryPositionState): Result<InventoryPosition, InventoryPositionError> {
    if (!isPersistableQuantity(state.onHandQuantity)
      || !isPersistableQuantity(state.reservedQuantity)
      || state.reservedQuantity > state.onHandQuantity) {
      return err({ code: "INVALID_REHYDRATED_STATE" });
    }

    return ok(new InventoryPosition(Object.freeze({ ...state })));
  }

  get snapshot(): InventoryPositionSnapshot {
    return Object.freeze({
      ...this.state,
      availableQuantity: this.availableQuantity,
    });
  }

  get availableQuantity(): bigint {
    return this.state.onHandQuantity - this.state.reservedQuantity;
  }

  receivePhysical(quantity: bigint): InventoryPositionTransition {
    const validation = validatePositiveQuantity(quantity);
    if (!validation.ok) return validation;
    return this.transition(this.state.onHandQuantity + quantity, this.state.reservedQuantity, quantity);
  }

  reserve(quantity: bigint): InventoryPositionTransition {
    const validation = validatePositiveQuantity(quantity);
    if (!validation.ok) return validation;
    if (quantity > this.availableQuantity) {
      return err({ code: "INSUFFICIENT_AVAILABLE", quantity });
    }
    return this.transition(this.state.onHandQuantity, this.state.reservedQuantity + quantity, quantity);
  }

  releaseReservation(quantity: bigint): InventoryPositionTransition {
    const validation = validatePositiveQuantity(quantity);
    if (!validation.ok) return validation;
    if (quantity > this.state.reservedQuantity) {
      return err({ code: "INSUFFICIENT_RESERVED", quantity });
    }
    return this.transition(this.state.onHandQuantity, this.state.reservedQuantity - quantity, quantity);
  }

  consumeReserved(quantity: bigint): InventoryPositionTransition {
    const validation = validatePositiveQuantity(quantity);
    if (!validation.ok) return validation;
    if (quantity > this.state.reservedQuantity) {
      return err({ code: "INSUFFICIENT_RESERVED", quantity });
    }
    return this.transition(this.state.onHandQuantity - quantity, this.state.reservedQuantity - quantity, quantity);
  }

  /** Fulfill stock handed directly to a customer without consuming a reservation. */
  fulfillAvailable(quantity: bigint): InventoryPositionTransition {
    const validation = validatePositiveQuantity(quantity);
    if (!validation.ok) return validation;
    if (quantity > this.availableQuantity) {
      return err({ code: "INSUFFICIENT_AVAILABLE", quantity });
    }
    return this.transition(this.state.onHandQuantity - quantity, this.state.reservedQuantity, quantity);
  }

  adjustGain(quantity: bigint): InventoryPositionTransition {
    const validation = validatePositiveQuantity(quantity);
    if (!validation.ok) return validation;
    return this.transition(this.state.onHandQuantity + quantity, this.state.reservedQuantity, quantity);
  }

  adjustLoss(quantity: bigint): InventoryPositionTransition {
    const validation = validatePositiveQuantity(quantity);
    if (!validation.ok) return validation;
    if (quantity > this.state.onHandQuantity) {
      return err({ code: "INSUFFICIENT_ON_HAND", quantity });
    }
    if (this.state.onHandQuantity - quantity < this.state.reservedQuantity) {
      return err({ code: "ON_HAND_WOULD_FALL_BELOW_RESERVED", quantity });
    }
    return this.transition(this.state.onHandQuantity - quantity, this.state.reservedQuantity, quantity);
  }

  private transition(
    onHandQuantity: bigint,
    reservedQuantity: bigint,
    quantity: bigint,
  ): InventoryPositionTransition {
    if (!isPersistableQuantity(onHandQuantity) || !isPersistableQuantity(reservedQuantity)) {
      return err({ code: "QUANTITY_OVERFLOW", quantity });
    }
    if (reservedQuantity < ZERO || reservedQuantity > onHandQuantity) {
      return err({ code: "INVALID_REHYDRATED_STATE" });
    }
    return ok(new InventoryPosition(Object.freeze({
      ...this.state,
      onHandQuantity,
      reservedQuantity,
    })));
  }
}

function validatePositiveQuantity(quantity: bigint): Result<true, InventoryPositionError> {
  if (quantity <= ZERO) return err({ code: "INVALID_QUANTITY", quantity });
  if (quantity > MAX_PERSISTED_QUANTITY) return err({ code: "QUANTITY_OVERFLOW", quantity });
  return ok(true);
}

function isPersistableQuantity(quantity: bigint): boolean {
  return quantity >= ZERO && quantity <= MAX_PERSISTED_QUANTITY;
}
