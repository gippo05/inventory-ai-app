export type InventoryWorkspaceState = "READY" | "EMPTY" | "ERROR";

export interface InventoryActorViewModel {
  readonly displayName: string;
  readonly roleLabel: "Owner" | "Manager" | "Cashier";
  readonly initials: string;
}

export interface InventorySelectionViewModel {
  readonly businessId: string;
  readonly locationId: string;
}

export interface InventoryPositionViewModel {
  readonly productId: string;
  readonly name: string;
  readonly sku: string;
  readonly status: "ACTIVE" | "INACTIVE";
  readonly onHand: string;
  readonly reserved: string;
  readonly available: string;
}

export interface InventoryBundleViewModel {
  readonly bundleId: string;
  readonly name: string;
  readonly sku: string;
  readonly status: "ACTIVE" | "INACTIVE";
  readonly available: string;
  readonly constraint: string;
}

export interface InventoryMovementViewModel {
  readonly id: string;
  readonly productName: string;
  readonly movementType: "STOCK_RECEIVED" | "ADJUSTMENT_GAIN" | "ADJUSTMENT_LOSS" | "DAMAGE" | "SALE_SHIPMENT" | "SALE_FULFILLMENT" | "RETURN_RESTOCK";
  readonly quantityDelta: string;
  readonly onHandAfter: string;
  readonly reservedAfter: string;
  readonly availableAfter: string;
  readonly occurredAt: string;
}

export interface InventoryReservationViewModel {
  readonly id: string;
  readonly productName: string;
  readonly quantity: string;
  readonly source: string;
  readonly status: "ACTIVE" | "RELEASED" | "CONSUMED";
  readonly createdAt: string;
}

export interface InventoryWorkspaceViewModel {
  readonly state: InventoryWorkspaceState;
  readonly businessName: string;
  readonly locationLabel: string;
  readonly actor: InventoryActorViewModel;
  readonly selection?: InventorySelectionViewModel;
  readonly positions: readonly InventoryPositionViewModel[];
  readonly bundles: readonly InventoryBundleViewModel[];
  readonly movements: readonly InventoryMovementViewModel[];
  readonly reservations: readonly InventoryReservationViewModel[];
  readonly errorMessage?: string;
}
