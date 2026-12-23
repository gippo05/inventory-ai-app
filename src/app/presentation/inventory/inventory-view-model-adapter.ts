import { calculateBundleAvailability, type BundleView, type ProductView } from "../../../modules/catalog";
import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { InventorySnapshot } from "../../../modules/inventory";
import type {
  InventoryActorViewModel,
  InventoryBundleViewModel,
  InventoryPositionViewModel,
  InventoryReservationViewModel,
  InventorySelectionViewModel,
  InventoryWorkspaceViewModel,
} from "./inventory-view-model";

function roleLabel(role: ExecutionContext["role"]): InventoryActorViewModel["roleLabel"] {
  if (role === "OWNER") return "Owner";
  if (role === "MANAGER") return "Manager";
  return "Cashier";
}

function initials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/u).filter(Boolean);
  if (parts.length === 0) return "U";
  return parts.slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "").join("");
}

function quantity(value: bigint): string {
  return value.toLocaleString("en-US");
}

function dateLabel(value: Date): string {
  return value.toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function sourceLabel(namespace: string, reference: string, lineReference: string | null): string {
  const line = lineReference ? ` · ${lineReference}` : "";
  return `${namespace} · ${reference}${line}`;
}

export function createInventoryWorkspaceViewModel(input: {
  readonly context: ExecutionContext;
  readonly actorDisplayName: string;
  readonly products: readonly ProductView[];
  readonly bundles: readonly BundleView[];
  readonly snapshot: InventorySnapshot;
}): InventoryWorkspaceViewModel {
  const positions = new Map(input.snapshot.positions.map((position) => [position.productId, position]));
  const productNames = new Map(input.products.map((product) => [product.id, product.name]));
  const productRows: InventoryPositionViewModel[] = input.products.map((product) => {
    const position = positions.get(product.id);
    return {
      productId: product.id,
      name: product.name,
      sku: product.sku,
      status: product.status,
      onHand: quantity(position?.onHandQuantity ?? BigInt(0)),
      reserved: quantity(position?.reservedQuantity ?? BigInt(0)),
      available: quantity(position?.availableQuantity ?? BigInt(0)),
    };
  });

  const availability = new Map(input.products.map((product) => [product.id, positions.get(product.id)?.availableQuantity ?? BigInt(0)]));
  const bundleRows: InventoryBundleViewModel[] = input.bundles.map((bundle) => {
    const result = calculateBundleAvailability(bundle.components, availability);
    const available = result.ok ? result.value : BigInt(0);
    const limiting = bundle.components
      .map((component) => ({
        product: productNames.get(component.productId) ?? "Unknown component",
        possible: (availability.get(component.productId) ?? BigInt(0)) / component.requiredQuantity,
      }))
      .toSorted((left, right) => left.possible < right.possible ? -1 : left.possible > right.possible ? 1 : 0)[0];
    return {
      bundleId: bundle.id,
      name: bundle.name,
      sku: bundle.sku,
      status: bundle.status,
      available: quantity(available),
      constraint: limiting ? `Limited by ${limiting.product}` : "No components defined",
    };
  });

  const movementRows = input.snapshot.movements.map((movement) => ({
    id: movement.id,
    productName: productNames.get(movement.productId) ?? "Unknown product",
    movementType: movement.movementType,
    quantityDelta: movement.quantityDelta > BigInt(0) ? `+${quantity(movement.quantityDelta)}` : quantity(movement.quantityDelta),
    onHandAfter: quantity(movement.onHandAfter),
    reservedAfter: quantity(movement.reservedAfter),
    availableAfter: quantity(movement.availableAfter),
    occurredAt: dateLabel(movement.occurredAt),
  }));

  const reservationRows: InventoryReservationViewModel[] = input.snapshot.reservations.map((reservation) => ({
    id: reservation.id,
    productName: productNames.get(reservation.productId) ?? "Unknown product",
    quantity: quantity(reservation.quantity),
    source: sourceLabel(reservation.sourceNamespace, reservation.sourceReference, reservation.sourceLineReference),
    status: reservation.status,
    createdAt: dateLabel(reservation.createdAt),
  }));

  const actor = {
    displayName: input.actorDisplayName,
    roleLabel: roleLabel(input.context.role),
    initials: initials(input.actorDisplayName),
  };
  const selection: InventorySelectionViewModel = {
    businessId: input.context.businessId,
    locationId: input.context.locationId,
  };
  return {
    state: productRows.length > 0 || bundleRows.length > 0 ? "READY" : "EMPTY",
    businessName: `Business · ${input.context.businessId.slice(0, 8)}`,
    locationLabel: input.snapshot.locationLabel,
    actor,
    selection,
    positions: productRows,
    bundles: bundleRows,
    movements: movementRows,
    reservations: reservationRows,
  };
}

export function createInventoryErrorViewModel(message: string): InventoryWorkspaceViewModel {
  return {
    state: "ERROR",
    businessName: "Business context required",
    locationLabel: "Unknown location",
    actor: { displayName: "Signed-in user", roleLabel: "Cashier", initials: "U" },
    positions: [],
    bundles: [],
    movements: [],
    reservations: [],
    errorMessage: message,
  };
}
