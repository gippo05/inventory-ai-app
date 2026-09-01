import { describe, expect, it } from "vitest";

import type { BundleView, ProductView } from "../../src/modules/catalog";
import { asBundleId, asProductId } from "../../src/modules/catalog";
import type { InventorySnapshot } from "../../src/modules/inventory";
import { asInventoryPositionId } from "../../src/modules/inventory";
import { createPosWorkspaceViewModel } from "../../src/app/presentation/pos/pos-view-model-adapter";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";

const businessId = asBusinessId("00000000-0000-4000-8000-000000000001");
const locationId = asLocationId("00000000-0000-4000-8000-000000000002");
const productId = asProductId("00000000-0000-4000-8000-000000000003");
const bundleId = asBundleId("00000000-0000-4000-8000-000000000004");

const php = (minorUnits: number) => Money.fromMinorUnits(BigInt(minorUnits), "PHP");

function product(): ProductView {
  return {
    id: productId,
    businessId,
    sku: "BAT-001",
    name: "Battery",
    category: "Power",
    status: "ACTIVE",
    currentCost: php(400),
    currentRetailPrice: php(1000),
    currentTechnicianPrice: php(800),
    archivedAt: null,
    images: [],
  };
}

function bundle(): BundleView {
  return {
    id: bundleId,
    businessId,
    sku: "KIT-001",
    name: "Battery Kit",
    status: "ACTIVE",
    currentRetailPrice: php(1800),
    currentTechnicianPrice: null,
    archivedAt: null,
    components: [{ productId, requiredQuantity: BigInt(2) }],
  };
}

function snapshot(): InventorySnapshot {
  return {
    locationLabel: "Main store",
    positions: [{
      id: asInventoryPositionId("00000000-0000-4000-8000-000000000005"),
      businessId,
      productId,
      locationId,
      onHandQuantity: BigInt(10),
      reservedQuantity: BigInt(2),
      availableQuantity: BigInt(8),
    }],
    movements: [],
    reservations: [],
  };
}

function context(role: "OWNER" | "MANAGER" | "CASHIER") {
  return {
    actorId: asActorId("00000000-0000-4000-8000-000000000006"),
    businessId,
    locationId,
    membershipId: asMembershipId("00000000-0000-4000-8000-000000000007"),
    role,
  } as const;
}

describe("POS read projection adapter", () => {
  it("derives bundle Available server-side and omits cost from the client projection", () => {
    const view = createPosWorkspaceViewModel({
      context: context("CASHIER"),
      actorDisplayName: "Casey Cashier",
      products: [product()],
      bundles: [bundle()],
      snapshot: snapshot(),
    });
    const productRow = view.items.find((item) => item.targetType === "PRODUCT");
    const bundleRow = view.items.find((item) => item.targetType === "BUNDLE");
    expect(productRow).toMatchObject({ availableQuantity: "8", retailPrice: { minorUnits: "1000" }, technicianPrice: { minorUnits: "800" } });
    expect(bundleRow).toMatchObject({ availableQuantity: "4", componentCount: 1 });
    expect(productRow).not.toHaveProperty("currentCost");
    expect(view.actor).toMatchObject({ roleLabel: "Cashier", canApplyManualDiscount: false });
  });

  it("exposes manual-discount convenience only for Owner and Manager", () => {
    const input = { products: [product()], bundles: [], snapshot: snapshot(), actorDisplayName: "Morgan" };
    expect(createPosWorkspaceViewModel({ ...input, context: context("OWNER") }).actor.canApplyManualDiscount).toBe(true);
    expect(createPosWorkspaceViewModel({ ...input, context: context("MANAGER") }).actor.canApplyManualDiscount).toBe(true);
  });
});
