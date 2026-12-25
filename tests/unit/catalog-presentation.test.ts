import { describe, expect, it } from "vitest";

import type { BundleView, ProductView } from "../../src/modules/catalog";
import { asBundleId, asProductId, asProductImageId, createObjectKey, createSha256Hex } from "../../src/modules/catalog";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import { createCatalogErrorViewModel, createCatalogWorkspaceViewModel, formatCatalogMoney } from "../../src/app/presentation/catalog/catalog-view-model-adapter";
import { catalogActionsForRole, filterCatalogItems } from "../../src/app/presentation/catalog/catalog-presentation";

const businessId = asBusinessId("00000000-0000-4000-8000-000000000001");
const objectKeyResult = createObjectKey("business/x/products/y/images/z.webp");
if (!objectKeyResult.ok) throw new Error("Expected valid fixture object key");
const fixtureObjectKey = objectKeyResult.value;
const sha256Result = createSha256Hex("a".repeat(64));
if (!sha256Result.ok) throw new Error("Expected valid fixture sha256");
const fixtureSha256 = sha256Result.value;
const context = {
  actorId: asActorId("00000000-0000-4000-8000-000000000002"),
  businessId,
  locationId: asLocationId("00000000-0000-4000-8000-000000000003"),
  membershipId: asMembershipId("00000000-0000-4000-8000-000000000004"),
  role: "MANAGER" as const,
};

function product(status: "ACTIVE" | "INACTIVE", archivedAt: Date | null = null): ProductView {
  return {
    id: asProductId("00000000-0000-4000-8000-000000000010"),
    businessId,
    sku: "LAMP-1",
    name: "Desk Lamp",
    category: "Lighting",
    status,
    currentCost: Money.fromMinorUnits(BigInt(10000), "PHP"),
    currentRetailPrice: Money.fromMinorUnits(BigInt(129900), "PHP"),
    currentTechnicianPrice: Money.fromMinorUnits(BigInt(119900), "PHP"),
    archivedAt,
    images: [{
      id: asProductImageId("00000000-0000-4000-8000-000000000011"),
      objectKey: fixtureObjectKey,
      contentType: "image/webp",
      byteLength: BigInt(42),
      width: 100,
      height: 100,
      sha256: fixtureSha256,
      sortOrder: 0,
      isPrimary: true,
      createdAt: new Date("2026-08-20T00:00:00Z"),
    }],
  };
}

function bundle(): BundleView {
  return {
    id: asBundleId("00000000-0000-4000-8000-000000000020"),
    businessId,
    sku: "SET-1",
    name: "Desk Set",
    status: "ACTIVE",
    currentRetailPrice: null,
    currentTechnicianPrice: null,
    archivedAt: null,
    components: [{ productId: product("ACTIVE").id, requiredQuantity: BigInt(2) }],
  };
}

describe("Catalog presentation adapter", () => {
  it("maps authoritative Product/Bundle records without inventing Inventory quantities", () => {
    const view = createCatalogWorkspaceViewModel({
      context,
      actorDisplayName: "Morgan Lee",
      products: [product("INACTIVE")],
      bundles: [bundle()],
    });
    expect(view.state).toBe("READY");
    expect(view.actor).toMatchObject({ displayName: "Morgan Lee", roleLabel: "Manager", initials: "ML" });
    expect(view.actions).toEqual({ canCreateProduct: true, canCreateBundle: true, canArchiveCatalogItem: true, canManagePricing: true });
    expect(view.items.find((item) => item.kind === "PRODUCT")).toMatchObject({
      status: "INACTIVE",
      retailPriceLabel: "PHP 1,299.00",
      technicianPriceLabel: "PHP 1,199.00",
    });
    expect(view.items.find((item) => item.kind === "BUNDLE")).toMatchObject({
      componentSummary: "1 component · 2 total units",
      retailPriceLabel: "Not set",
      technicianPriceLabel: "Not set",
    });
    expect(view.items.some((item) => "availability" in item)).toBe(false);
  });

  it("distinguishes inactive from terminal archive and formats currency minor units", () => {
    const archived = createCatalogWorkspaceViewModel({
      context,
      actorDisplayName: "User",
      products: [product("INACTIVE", new Date("2026-08-20T00:00:00Z"))],
      bundles: [],
    });
    expect(archived.items[0]?.status).toBe("ARCHIVED");
    expect(formatCatalogMoney(Money.fromMinorUnits(BigInt(1250), "USD"))).toBe("USD 12.50");
    expect(formatCatalogMoney(Money.fromMinorUnits(BigInt(1250), "JPY"))).toBe("JPY 1,250");
  });

  it("provides role-safe filtering and generic error state", () => {
    const view = createCatalogWorkspaceViewModel({ context, actorDisplayName: "User", products: [product("ACTIVE")], bundles: [bundle()] });
    expect(filterCatalogItems(view.items, "lamp", "ALL", "ACTIVE")).toHaveLength(1);
    expect(filterCatalogItems(view.items, "", "BUNDLE", "ALL")).toHaveLength(1);
    expect(createCatalogErrorViewModel("Unavailable")).toMatchObject({ state: "ERROR", errorMessage: "Unavailable", items: [] });
  });

  it("exposes management controls only for Owner and Manager presentation roles", () => {
    const managementActions = { canCreateProduct: true, canCreateBundle: true, canArchiveCatalogItem: true, canManagePricing: true };
    expect(catalogActionsForRole("Owner")).toEqual(managementActions);
    expect(catalogActionsForRole("Manager")).toEqual(managementActions);
    expect(catalogActionsForRole("Cashier")).toEqual({
      canCreateProduct: false,
      canCreateBundle: false,
      canArchiveCatalogItem: false,
      canManagePricing: false,
    });
  });
});
