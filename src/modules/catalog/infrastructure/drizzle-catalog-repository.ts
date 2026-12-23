import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";

import { asBusinessId, type BusinessId } from "../../../shared/primitives/identifiers";
import { Money } from "../../../shared/primitives/money";
import type { TransactionContext } from "../../../shared/primitives/transaction";
import { postgresErrorCode } from "../../../shared/infrastructure/database/postgres-error";
import {
  CatalogRepositoryError,
  type BundleComponentView,
  type BundleView,
  type CatalogPriceHistoryEntry,
  type CatalogRepository,
  type CatalogRepositoryFactory,
  type CreateBundleCommand,
  type CreateProductCommand,
  type PriceHistoryTarget,
  type ProductImageView,
  type ProductView,
  type UpdateBundleCommand,
  type UpdateProductCommand,
} from "../application/catalog-operations";
import { createObjectKey, createSha256Hex } from "../application/ports/object-storage";
import { asBundleId, asProductId, asProductImageId, type BundleId, type ProductId } from "../domain/identifiers";
import { bundleComponents, bundles, catalogPriceHistory, catalogSchema, productImages, products } from "./schema";

type CatalogDatabase = PostgresJsDatabase<typeof catalogSchema>;

export class DrizzleCatalogRepository implements CatalogRepository {
  constructor(private readonly transaction: TransactionContext) {}

  async createProduct(input: Omit<CreateProductCommand, "currentCost" | "currentRetailPrice" | "currentTechnicianPrice"> & {
    readonly currentCost: Money | null;
    readonly currentRetailPrice: Money | null;
    readonly currentTechnicianPrice: Money | null;
  }): Promise<ProductView> {
    try {
      const rows = await this.db.insert(products).values({
        businessId: input.businessId,
        sku: input.sku,
        skuNormalized: input.sku,
        name: input.name,
        category: input.category,
        ...moneyColumns("cost", input.currentCost),
        ...moneyColumns("retailPrice", input.currentRetailPrice),
        ...moneyColumns("technicianPrice", input.currentTechnicianPrice),
      }).returning({ id: products.id });
      const id = rows[0]?.id;
      if (!id) throw new CatalogRepositoryError("PERSISTENCE_FAILED");
      return this.requireProduct(input.businessId, asProductId(id));
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async lockProduct(businessId: BusinessId, productId: ProductId): Promise<ProductView | null> {
    const rows = await this.transaction.query(
      `select id from public.products
       where id = $1::uuid and business_id = $2::uuid
         and public.current_user_has_any_business_role(
           business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
         )
       for update`,
      [productId, businessId],
    );
    return rows.length === 1 ? this.getProduct(businessId, productId) : null;
  }

  async lockProductForCommerce(businessId: BusinessId, productId: ProductId): Promise<ProductView | null> {
    const rows = await this.transaction.query(
      "select id from public.lock_catalog_product_for_commerce($1::uuid, $2::uuid)",
      [businessId, productId],
    );
    return rows.length === 1 ? this.getProduct(businessId, productId) : null;
  }

  async updateProduct(
    productId: ProductId,
    changes: Omit<UpdateProductCommand, "businessId" | "productId">,
  ): Promise<ProductView | null> {
    try {
      const values: ProductUpdateValues = { updatedAt: sql`now()` };
      if (changes.sku !== undefined) values.sku = changes.sku;
      if (changes.name !== undefined) values.name = changes.name;
      if (changes.category !== undefined) values.category = changes.category;
      if (changes.status !== undefined) values.status = changes.status;
      if (changes.currentCost !== undefined) Object.assign(values, moneyColumns("cost", changes.currentCost));
      if (changes.currentRetailPrice !== undefined) Object.assign(values, moneyColumns("retailPrice", changes.currentRetailPrice));
      if (changes.currentTechnicianPrice !== undefined) Object.assign(values, moneyColumns("technicianPrice", changes.currentTechnicianPrice));
      const rows = await this.db.update(products).set(values).where(eq(products.id, productId)).returning({ businessId: products.businessId });
      const businessId = rows[0]?.businessId;
      return businessId ? this.getProduct(asBusinessId(businessId), productId) : null;
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async archiveProduct(productId: ProductId): Promise<ProductView | null> {
    try {
      const rows = await this.db.update(products).set({
        status: "INACTIVE",
        archivedAt: sql`now()`,
        updatedAt: sql`now()`,
      }).where(eq(products.id, productId)).returning({ businessId: products.businessId });
      const businessId = rows[0]?.businessId;
      return businessId ? this.getProduct(asBusinessId(businessId), productId) : null;
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async createBundle(input: Omit<CreateBundleCommand, "currentRetailPrice" | "currentTechnicianPrice"> & {
    readonly currentRetailPrice: Money | null;
    readonly currentTechnicianPrice: Money | null;
  }): Promise<BundleView> {
    try {
      const rows = await this.db.insert(bundles).values({
        businessId: input.businessId,
        sku: input.sku,
        skuNormalized: input.sku,
        name: input.name,
        currentRetailPriceMinor: input.currentRetailPrice?.minorUnits ?? null,
        currentRetailPriceCurrency: input.currentRetailPrice?.currency ?? null,
        currentTechnicianPriceMinor: input.currentTechnicianPrice?.minorUnits ?? null,
        currentTechnicianPriceCurrency: input.currentTechnicianPrice?.currency ?? null,
      }).returning({ id: bundles.id });
      const id = rows[0]?.id;
      if (!id) throw new CatalogRepositoryError("PERSISTENCE_FAILED");
      const bundleId = asBundleId(id);
      await this.replaceBundleComponents(bundleId, input.businessId, input.components);
      return this.requireBundle(input.businessId, bundleId);
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async lockBundle(businessId: BusinessId, bundleId: BundleId): Promise<BundleView | null> {
    const rows = await this.transaction.query(
      `select id from public.bundles
       where id = $1::uuid and business_id = $2::uuid
         and public.current_user_has_any_business_role(
           business_id, array['OWNER', 'MANAGER']::public.business_membership_role[]
         )
       for update`,
      [bundleId, businessId],
    );
    return rows.length === 1 ? this.getBundle(businessId, bundleId) : null;
  }

  async lockBundleForCommerce(businessId: BusinessId, bundleId: BundleId): Promise<BundleView | null> {
    const rows = await this.transaction.query(
      "select id from public.lock_catalog_bundle_for_commerce($1::uuid, $2::uuid)",
      [businessId, bundleId],
    );
    return rows.length === 1 ? this.getBundle(businessId, bundleId) : null;
  }

  async updateBundle(
    bundleId: BundleId,
    changes: Omit<UpdateBundleCommand, "businessId" | "bundleId">,
  ): Promise<BundleView | null> {
    try {
      const values: BundleUpdateValues = { updatedAt: sql`now()` };
      if (changes.sku !== undefined) values.sku = changes.sku;
      if (changes.name !== undefined) values.name = changes.name;
      if (changes.status !== undefined) values.status = changes.status;
      if (changes.currentRetailPrice !== undefined) {
        values.currentRetailPriceMinor = changes.currentRetailPrice?.minorUnits ?? null;
        values.currentRetailPriceCurrency = changes.currentRetailPrice?.currency ?? null;
      }
      if (changes.currentTechnicianPrice !== undefined) {
        values.currentTechnicianPriceMinor = changes.currentTechnicianPrice?.minorUnits ?? null;
        values.currentTechnicianPriceCurrency = changes.currentTechnicianPrice?.currency ?? null;
      }
      const rows = await this.db.update(bundles).set(values).where(eq(bundles.id, bundleId)).returning({ businessId: bundles.businessId });
      const businessId = rows[0]?.businessId;
      return businessId ? this.getBundle(asBusinessId(businessId), bundleId) : null;
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async archiveBundle(bundleId: BundleId): Promise<BundleView | null> {
    try {
      const rows = await this.db.update(bundles).set({
        status: "INACTIVE",
        archivedAt: sql`now()`,
        updatedAt: sql`now()`,
      }).where(eq(bundles.id, bundleId)).returning({ businessId: bundles.businessId });
      const businessId = rows[0]?.businessId;
      return businessId ? this.getBundle(asBusinessId(businessId), bundleId) : null;
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async replaceBundleComponents(
    bundleId: BundleId,
    businessId: BusinessId,
    components: readonly BundleComponentView[],
  ): Promise<void> {
    try {
      await this.db.delete(bundleComponents).where(eq(bundleComponents.bundleId, bundleId));
      await this.db.insert(bundleComponents).values(components.map((component) => ({
        businessId,
        bundleId,
        productId: component.productId,
        requiredQuantity: component.requiredQuantity,
      })));
    } catch (error) {
      mapDatabaseError(error);
    }
  }

  async listProducts(businessId: BusinessId): Promise<readonly ProductView[]> {
    const rows = await this.db.select().from(products).where(eq(products.businessId, businessId)).orderBy(asc(products.name), asc(products.id));
    return Promise.all(rows.map((row) => this.mapProduct(row)));
  }

  async getProduct(businessId: BusinessId, productId: ProductId): Promise<ProductView | null> {
    const rows = await this.db.select().from(products).where(and(eq(products.businessId, businessId), eq(products.id, productId))).limit(1);
    return rows[0] ? this.mapProduct(rows[0]) : null;
  }

  async listBundles(businessId: BusinessId): Promise<readonly BundleView[]> {
    const rows = await this.db.select().from(bundles).where(eq(bundles.businessId, businessId)).orderBy(asc(bundles.name), asc(bundles.id));
    return Promise.all(rows.map((row) => this.mapBundle(row)));
  }

  async getBundle(businessId: BusinessId, bundleId: BundleId): Promise<BundleView | null> {
    const rows = await this.db.select().from(bundles).where(and(eq(bundles.businessId, businessId), eq(bundles.id, bundleId))).limit(1);
    return rows[0] ? this.mapBundle(rows[0]) : null;
  }

  async listPriceHistory(
    businessId: BusinessId,
    target: PriceHistoryTarget,
  ): Promise<readonly CatalogPriceHistoryEntry[]> {
    const targetCondition = target.kind === "PRODUCT"
      ? eq(catalogPriceHistory.productId, target.id)
      : eq(catalogPriceHistory.bundleId, target.id);
    const rows = await this.db.select().from(catalogPriceHistory)
      .where(and(eq(catalogPriceHistory.businessId, businessId), targetCondition))
      .orderBy(asc(catalogPriceHistory.revision));
    return rows.map((row) => ({
      revision: row.revision,
      priceKind: row.priceKind,
      money: row.amountMinor === null || row.currency === null
        ? null
        : Money.fromMinorUnits(row.amountMinor, row.currency),
      effectiveAt: row.effectiveAt,
    }));
  }

  private async requireProduct(businessId: BusinessId, productId: ProductId): Promise<ProductView> {
    const product = await this.getProduct(businessId, productId);
    if (!product) throw new CatalogRepositoryError("PERSISTENCE_FAILED");
    return product;
  }

  private async requireBundle(businessId: BusinessId, bundleId: BundleId): Promise<BundleView> {
    const bundle = await this.getBundle(businessId, bundleId);
    if (!bundle) throw new CatalogRepositoryError("PERSISTENCE_FAILED");
    return bundle;
  }

  private async mapProduct(row: typeof products.$inferSelect): Promise<ProductView> {
    const imageRows = await this.db.select().from(productImages)
      .where(eq(productImages.productId, row.id)).orderBy(asc(productImages.sortOrder));
    return {
      id: asProductId(row.id),
      businessId: asBusinessId(row.businessId),
      sku: row.sku,
      name: row.name,
      category: row.category,
      status: row.status,
      currentCost: readMoney(row.currentCostMinor, row.currentCostCurrency),
      currentRetailPrice: readMoney(row.currentRetailPriceMinor, row.currentRetailPriceCurrency),
      currentTechnicianPrice: readMoney(row.currentTechnicianPriceMinor, row.currentTechnicianPriceCurrency),
      archivedAt: row.archivedAt,
      images: imageRows.map((imageRow) => mapImage(imageRow)),
    };
  }

  private async mapBundle(row: typeof bundles.$inferSelect): Promise<BundleView> {
    const componentRows = await this.db.select().from(bundleComponents)
      .where(eq(bundleComponents.bundleId, row.id)).orderBy(asc(bundleComponents.productId));
    return {
      id: asBundleId(row.id),
      businessId: asBusinessId(row.businessId),
      sku: row.sku,
      name: row.name,
      status: row.status,
      currentRetailPrice: readMoney(row.currentRetailPriceMinor, row.currentRetailPriceCurrency),
      currentTechnicianPrice: readMoney(row.currentTechnicianPriceMinor, row.currentTechnicianPriceCurrency),
      archivedAt: row.archivedAt,
      components: componentRows.map((component) => ({
        productId: asProductId(component.productId),
        requiredQuantity: component.requiredQuantity,
      })),
    };
  }

  private get db(): CatalogDatabase {
    return drizzle(this.transaction.driver as Sql, { schema: catalogSchema });
  }
}

export class DrizzleCatalogRepositoryFactory implements CatalogRepositoryFactory {
  forTransaction(context: TransactionContext): DrizzleCatalogRepository {
    return new DrizzleCatalogRepository(context);
  }
}

type ProductUpdateValues = Omit<Partial<typeof products.$inferInsert>, "updatedAt"> & { readonly updatedAt?: SQL };
type BundleUpdateValues = Omit<Partial<typeof bundles.$inferInsert>, "updatedAt"> & { readonly updatedAt?: SQL };

function moneyColumns(kind: "cost" | "retailPrice" | "technicianPrice", money: Money | null) {
  if (kind === "cost") return { currentCostMinor: money?.minorUnits ?? null, currentCostCurrency: money?.currency ?? null };
  if (kind === "retailPrice") return { currentRetailPriceMinor: money?.minorUnits ?? null, currentRetailPriceCurrency: money?.currency ?? null };
  return { currentTechnicianPriceMinor: money?.minorUnits ?? null, currentTechnicianPriceCurrency: money?.currency ?? null };
}

function readMoney(minorUnits: bigint | null, currency: string | null): Money | null {
  if (minorUnits === null && currency === null) return null;
  if (minorUnits === null || currency === null) throw new CatalogRepositoryError("INVALID_STATE");
  try {
    return Money.fromMinorUnits(minorUnits, currency);
  } catch {
    throw new CatalogRepositoryError("INVALID_STATE");
  }
}

function mapImage(row: typeof productImages.$inferSelect): ProductImageView {
  const objectKey = createObjectKey(row.objectKey);
  const sha256 = createSha256Hex(row.sha256);
  if (!objectKey.ok || !sha256.ok || row.contentType !== "image/webp") {
    throw new CatalogRepositoryError("INVALID_STATE");
  }
  return {
    id: asProductImageId(row.id),
    objectKey: objectKey.value,
    contentType: row.contentType,
    byteLength: row.byteLength,
    width: row.width,
    height: row.height,
    sha256: sha256.value,
    sortOrder: row.sortOrder,
    isPrimary: row.isPrimary,
    createdAt: row.createdAt,
  };
}

function mapDatabaseError(error: unknown): never {
  if (error instanceof CatalogRepositoryError) throw error;
  const code = postgresErrorCode(error) ?? "";
  if (code === "23505") throw new CatalogRepositoryError("CONFLICT", true);
  if (code === "23503") throw new CatalogRepositoryError("INVALID_REFERENCE", true);
  if (code === "23514" || code === "22P02") throw new CatalogRepositoryError("INVALID_STATE", true);
  if (code === "42501") throw new CatalogRepositoryError("NOT_AUTHORIZED", true);
  throw new CatalogRepositoryError("PERSISTENCE_FAILED", true);
}
