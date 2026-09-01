import {
  calculateBundleAvailability,
  type BundleView,
  type ProductView,
} from "../../../modules/catalog";
import { Capability, hasCapability } from "../../../modules/organization";
import type { InventorySnapshot } from "../../../modules/inventory";
import type { ExecutionContext } from "../../../shared/primitives/execution-context";
import type { MoneySnapshot } from "../../../shared/primitives/money";
import type {
  PosActorViewModel,
  PosSellableViewModel,
  PosWorkspaceViewModel,
} from "./pos-view-model";

function roleLabel(role: ExecutionContext["role"]): PosActorViewModel["roleLabel"] {
  if (role === "OWNER") return "Owner";
  if (role === "MANAGER") return "Manager";
  return "Cashier";
}

function initials(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  const value = parts.slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "").join("");
  return value || "U";
}

function moneySnapshot(value: { toSnapshot(): MoneySnapshot } | null): MoneySnapshot | null {
  return value?.toSnapshot() ?? null;
}

function safeAvailability(value: bigint): bigint {
  return value < BigInt(0) ? BigInt(0) : value;
}

function productRows(
  products: readonly ProductView[],
  availability: ReadonlyMap<ProductView["id"], bigint>,
): PosSellableViewModel[] {
  return products
    .filter((product) => product.status === "ACTIVE" && product.archivedAt === null)
    .map((product) => ({
      id: product.id,
      targetType: "PRODUCT",
      name: product.name,
      sku: product.sku,
      retailPrice: moneySnapshot(product.currentRetailPrice),
      technicianPrice: moneySnapshot(product.currentTechnicianPrice),
      availableQuantity: safeAvailability(availability.get(product.id) ?? BigInt(0)).toString(),
      hasImage: product.images.length > 0,
    }));
}

function bundleRows(
  bundles: readonly BundleView[],
  availability: ReadonlyMap<ProductView["id"], bigint>,
): PosSellableViewModel[] {
  return bundles
    .filter((bundle) => bundle.status === "ACTIVE" && bundle.archivedAt === null)
    .map((bundle) => {
      const result = calculateBundleAvailability(bundle.components, availability);
      const available = result.ok ? result.value : BigInt(0);
      return {
        id: bundle.id,
        targetType: "BUNDLE" as const,
        name: bundle.name,
        sku: bundle.sku,
        retailPrice: moneySnapshot(bundle.currentRetailPrice),
        technicianPrice: moneySnapshot(bundle.currentTechnicianPrice),
        availableQuantity: safeAvailability(available).toString(),
        hasImage: false,
        componentCount: bundle.components.length,
      };
    });
}

export function createPosWorkspaceViewModel(input: {
  readonly context: ExecutionContext;
  readonly actorDisplayName: string;
  readonly products: readonly ProductView[];
  readonly bundles: readonly BundleView[];
  readonly snapshot: InventorySnapshot;
}): PosWorkspaceViewModel {
  const availability = new Map(input.snapshot.positions.map((position) => [position.productId, position.availableQuantity]));
  const items = [...productRows(input.products, availability), ...bundleRows(input.bundles, availability)]
    .sort((left, right) => left.name.localeCompare(right.name) || left.targetType.localeCompare(right.targetType));
  const role = roleLabel(input.context.role);
  return {
    state: items.length > 0 ? "READY" : "EMPTY",
    businessName: `Business · ${input.context.businessId.slice(0, 8)}`,
    locationLabel: input.snapshot.locationLabel,
    actor: {
      displayName: input.actorDisplayName,
      roleLabel: role,
      initials: initials(input.actorDisplayName),
      canApplyManualDiscount: hasCapability(input.context.role, Capability.APPLY_MANUAL_DISCOUNT),
    },
    selection: {
      businessId: input.context.businessId,
      locationId: input.context.locationId,
    },
    items,
  };
}

export function createPosLoadingViewModel(): PosWorkspaceViewModel {
  return {
    state: "LOADING",
    businessName: "Loading Business context",
    locationLabel: "Loading location",
    actor: {
      displayName: "Signed-in user",
      roleLabel: "Cashier",
      initials: "U",
      canApplyManualDiscount: false,
    },
    items: [],
  };
}

export function createPosErrorViewModel(message: string): PosWorkspaceViewModel {
  return {
    state: "ERROR",
    businessName: "Business context required",
    locationLabel: "Unknown location",
    actor: {
      displayName: "Signed-in user",
      roleLabel: "Cashier",
      initials: "U",
      canApplyManualDiscount: false,
    },
    items: [],
    errorMessage: message,
  };
}
