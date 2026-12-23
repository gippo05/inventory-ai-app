import { describe, expect, it } from "vitest";

import {
  CatalogApplicationError,
  CatalogCommandService,
  CatalogQueryService,
  CatalogRepositoryError,
  TransactionBoundCatalogCommerceReaderFactory,
  asBundleId,
  asProductId,
  type BundleView,
  type CatalogRepository,
  type ProductView,
} from "../../src/modules/catalog";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import { Money } from "../../src/shared/primitives/money";
import type { TransactionContext, TransactionManager } from "../../src/shared/primitives/transaction";

const actorId = asActorId("11111111-1111-1111-1111-111111111111");
const businessId = asBusinessId("22222222-2222-2222-2222-222222222222");
const foreignBusinessId = asBusinessId("99999999-9999-9999-9999-999999999999");
const productId = asProductId("33333333-3333-3333-3333-333333333333");
const bundleId = asBundleId("44444444-4444-4444-4444-444444444444");

function context(role: ExecutionContext["role"] = "OWNER"): ExecutionContext {
  return {
    actorId,
    businessId,
    locationId: asLocationId("55555555-5555-5555-5555-555555555555"),
    membershipId: asMembershipId("66666666-6666-6666-6666-666666666666"),
    role,
  };
}

const product: ProductView = {
  id: productId,
  businessId,
  sku: "SKU-1",
  name: "Product",
  category: "General",
  status: "ACTIVE",
  currentCost: Money.fromMinorUnits(BigInt(100), "PHP"),
  currentRetailPrice: Money.fromMinorUnits(BigInt(200), "PHP"),
  currentTechnicianPrice: Money.fromMinorUnits(BigInt(180), "PHP"),
  archivedAt: null,
  images: [],
};

const bundle: BundleView = {
  id: bundleId,
  businessId,
  sku: "BUNDLE-1",
  name: "Bundle",
  status: "ACTIVE",
  currentRetailPrice: Money.fromMinorUnits(BigInt(300), "PHP"),
  currentTechnicianPrice: null,
  archivedAt: null,
  components: [{ productId, requiredQuantity: BigInt(2) }],
};

class TestTransactions implements TransactionManager {
  calls = 0;
  actor: string | undefined;
  withinTransaction<T>(work: (context: TransactionContext) => Promise<T>): Promise<T> {
    const tx: TransactionContext = { kind: "transaction", driver: {}, query: () => Promise.resolve([]), withOperationScope: (_operation, inner) => inner(tx) };
    return work(tx);
  }
  withinActorTransaction<T>(actor: typeof actorId, work: (context: TransactionContext) => Promise<T>): Promise<T> {
    this.calls += 1;
    this.actor = actor;
    return this.withinTransaction(work);
  }
}

function repository(overrides: Partial<CatalogRepository> = {}): CatalogRepository {
  return {
    createProduct() { return Promise.resolve(product); },
    lockProduct() { return Promise.resolve(product); },
    lockProductForCommerce() { return Promise.resolve(product); },
    updateProduct() { return Promise.resolve(product); },
    archiveProduct() { return Promise.resolve({ ...product, status: "INACTIVE", archivedAt: new Date() }); },
    createBundle() { return Promise.resolve(bundle); },
    lockBundle() { return Promise.resolve(bundle); },
    lockBundleForCommerce() { return Promise.resolve(bundle); },
    updateBundle() { return Promise.resolve(bundle); },
    archiveBundle() { return Promise.resolve({ ...bundle, status: "INACTIVE", archivedAt: new Date() }); },
    async replaceBundleComponents() {},
    listProducts() { return Promise.resolve([product]); },
    getProduct() { return Promise.resolve(product); },
    listBundles() { return Promise.resolve([bundle]); },
    getBundle() { return Promise.resolve(bundle); },
    listPriceHistory() { return Promise.resolve([]); },
    ...overrides,
  };
}

function commands(role: ExecutionContext["role"] | null, repo = repository()) {
  const transactions = new TestTransactions();
  return {
    transactions,
    service: new CatalogCommandService(
      { getExecutionContext: () => Promise.resolve(role === null ? null : context(role)) },
      transactions,
      { forTransaction: () => repo },
    ),
  };
}

describe("Catalog command and query services", () => {
  it("denies unauthenticated and CASHIER mutations before opening a transaction", async () => {
    const unauthenticated = commands(null);
    await expect(unauthenticated.service.createProduct({ businessId, sku: "SKU", name: "Name", category: "General" }))
      .rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(unauthenticated.transactions.calls).toBe(0);

    const cashier = commands("CASHIER");
    await expect(cashier.service.archiveProduct(businessId, productId))
      .rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect(cashier.transactions.calls).toBe(0);
  });

  it("validates Product Money and Bundle components without persistence", async () => {
    const owner = commands("OWNER");
    await expect(owner.service.createProduct({
      businessId,
      sku: " ",
      name: "Name",
      category: "General",
    })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(owner.service.createProduct({
      businessId,
      sku: "SKU",
      name: "Name",
      category: "General",
      currentCost: Money.fromMinorUnits(BigInt(1), "PHP"),
      currentRetailPrice: Money.fromMinorUnits(BigInt(2), "USD"),
    })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(owner.service.createBundle({
      businessId,
      sku: "BUNDLE",
      name: "Bundle",
      components: [],
    })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(owner.transactions.calls).toBe(0);
  });

  it("locks and composes partial Product pricing before update", async () => {
    let updated = false;
    const owner = commands("OWNER", repository({
      updateProduct() { updated = true; return Promise.resolve(product); },
    }));
    await expect(owner.service.updateProduct({
      businessId,
      productId,
      currentRetailPrice: Money.fromMinorUnits(BigInt(2), "USD"),
    })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    expect(updated).toBe(false);
    expect(owner.transactions.calls).toBe(0);
  });

  it("maps repository errors without exposing database messages", async () => {
    const owner = commands("OWNER", repository({
      createProduct() { return Promise.reject(new CatalogRepositoryError("CONFLICT")); },
    }));
    await expect(owner.service.createProduct({ businessId, sku: "SKU", name: "Name", category: "General" }))
      .rejects.toEqual(new CatalogApplicationError("CONFLICT"));

    const unknown = commands("OWNER", repository({
      createProduct() { return Promise.reject(new Error("raw database detail")); },
    }));
    await expect(unknown.service.createProduct({ businessId, sku: "SKU", name: "Name", category: "General" }))
      .rejects.toEqual(new CatalogApplicationError("PERSISTENCE_FAILED"));
  });

  it("allows READ_CATALOG queries for CASHIER but rejects a forged Business", async () => {
    const transactions = new TestTransactions();
    const queries = new CatalogQueryService(
      { getExecutionContext: () => Promise.resolve(context("CASHIER")) },
      transactions,
      { forTransaction: () => repository() },
    );
    await expect(queries.listProducts(businessId)).resolves.toEqual([{ ...product, currentCost: null }]);
    await expect(queries.listProducts(foreignBusinessId)).rejects.toMatchObject({ code: "NOT_AUTHORIZED" });
    expect(transactions.calls).toBe(1);
  });

  it("exposes a transaction-bound Commerce reader without starting a transaction or leaking infrastructure", async () => {
    const factory = new TransactionBoundCatalogCommerceReaderFactory({ forTransaction: () => repository() });
    const readerTx: TransactionContext = { kind: "transaction", driver: {}, query: () => Promise.resolve([]), withOperationScope: (_operation, inner) => inner(readerTx) };
    const reader = factory.forTransaction(readerTx);
    await expect(reader.resolveProduct(businessId, productId)).resolves.toMatchObject({
      targetType: "PRODUCT",
      currentRetailPrice: product.currentRetailPrice,
      currentTechnicianPrice: product.currentTechnicianPrice,
      currentCost: product.currentCost,
    });
    await expect(reader.resolvePrice({
      businessId,
      target: { kind: "PRODUCT", id: productId },
      tier: "TECHNICIAN",
      expectedDisplayedPrice: Money.fromMinorUnits(BigInt(180), "PHP"),
    })).resolves.toEqual({
      tier: "TECHNICIAN",
      currentPrice: product.currentTechnicianPrice,
      configured: true,
      matchesExpected: true,
    });
    await expect(reader.resolvePrice({
      businessId,
      target: { kind: "PRODUCT", id: productId },
      tier: "TECHNICIAN",
    })).resolves.toMatchObject({ configured: true, matchesExpected: null });
  });
});
