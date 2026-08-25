import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

/** Infrastructure mirrors for the authoritative Sprint 1 Catalog migration. */
export const catalogItemStatus = pgEnum("catalog_item_status", ["ACTIVE", "INACTIVE"]);
export const catalogPriceKind = pgEnum("catalog_price_kind", [
  "PRODUCT_COST",
  "PRODUCT_RETAIL_PRICE",
  "PRODUCT_TECHNICIAN_PRICE",
  "BUNDLE_RETAIL_PRICE",
  "BUNDLE_TECHNICIAN_PRICE",
]);

export const products = pgTable("products", {
  id: uuid("id").primaryKey().defaultRandom(),
  businessId: uuid("business_id").notNull(),
  sku: text("sku").notNull(),
  skuNormalized: text("sku_normalized").notNull(),
  name: text("name").notNull(),
  category: text("category").notNull(),
  status: catalogItemStatus("status").notNull().default("ACTIVE"),
  currentCostMinor: bigint("current_cost_minor", { mode: "bigint" }),
  currentCostCurrency: varchar("current_cost_currency", { length: 3 }),
  currentRetailPriceMinor: bigint("current_retail_price_minor", { mode: "bigint" }),
  currentRetailPriceCurrency: varchar("current_retail_price_currency", { length: 3 }),
  currentTechnicianPriceMinor: bigint("current_technician_price_minor", { mode: "bigint" }),
  currentTechnicianPriceCurrency: varchar("current_technician_price_currency", { length: 3 }),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  idBusinessKey: unique("products_id_business_key").on(table.id, table.businessId),
  businessSkuKey: uniqueIndex("products_business_sku_normalized_key").on(table.businessId, table.skuNormalized),
  businessIdIdx: index("products_business_id_idx").on(table.businessId),
  costPair: check("products_cost_pair", sql`(${table.currentCostMinor} is null) = (${table.currentCostCurrency} is null)`),
  retailPricePair: check("products_retail_price_pair", sql`(${table.currentRetailPriceMinor} is null) = (${table.currentRetailPriceCurrency} is null)`),
  technicianPricePair: check("products_technician_price_pair", sql`(${table.currentTechnicianPriceMinor} is null) = (${table.currentTechnicianPriceCurrency} is null)`),
  technicianPriceCurrencyFormat: check("products_technician_price_currency_format", sql`${table.currentTechnicianPriceCurrency} is null or ${table.currentTechnicianPriceCurrency} ~ '^[A-Z]{3}$'`),
  costOperatingCurrency: check("products_cost_operating_currency", sql`${table.currentCostCurrency} is null or ${table.currentCostCurrency} = 'PHP'`),
  retailOperatingCurrency: check("products_retail_operating_currency", sql`${table.currentRetailPriceCurrency} is null or ${table.currentRetailPriceCurrency} = 'PHP'`),
  technicianOperatingCurrency: check("products_technician_operating_currency", sql`${table.currentTechnicianPriceCurrency} is null or ${table.currentTechnicianPriceCurrency} = 'PHP'`),
  nonnegativeCost: check("products_nonnegative_cost", sql`${table.currentCostMinor} is null or ${table.currentCostMinor} >= 0`),
  nonnegativeRetailPrice: check("products_nonnegative_retail_price", sql`${table.currentRetailPriceMinor} is null or ${table.currentRetailPriceMinor} >= 0`),
  nonnegativeTechnicianPrice: check("products_nonnegative_technician_price", sql`${table.currentTechnicianPriceMinor} is null or ${table.currentTechnicianPriceMinor} >= 0`),
  sameCurrency: check("products_money_same_currency", sql`
    (${table.currentCostCurrency} is null or ${table.currentRetailPriceCurrency} is null or ${table.currentCostCurrency} = ${table.currentRetailPriceCurrency})
    and (${table.currentCostCurrency} is null or ${table.currentTechnicianPriceCurrency} is null or ${table.currentCostCurrency} = ${table.currentTechnicianPriceCurrency})
    and (${table.currentRetailPriceCurrency} is null or ${table.currentTechnicianPriceCurrency} is null or ${table.currentRetailPriceCurrency} = ${table.currentTechnicianPriceCurrency})`),
  archiveRequiresInactive: check("products_archive_requires_inactive", sql`${table.archivedAt} is null or ${table.status} = 'INACTIVE'`),
}));

export const bundles = pgTable("bundles", {
  id: uuid("id").primaryKey().defaultRandom(),
  businessId: uuid("business_id").notNull(),
  sku: text("sku").notNull(),
  skuNormalized: text("sku_normalized").notNull(),
  name: text("name").notNull(),
  status: catalogItemStatus("status").notNull().default("ACTIVE"),
  currentRetailPriceMinor: bigint("current_retail_price_minor", { mode: "bigint" }),
  currentRetailPriceCurrency: varchar("current_retail_price_currency", { length: 3 }),
  currentTechnicianPriceMinor: bigint("current_technician_price_minor", { mode: "bigint" }),
  currentTechnicianPriceCurrency: varchar("current_technician_price_currency", { length: 3 }),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  idBusinessKey: unique("bundles_id_business_key").on(table.id, table.businessId),
  businessSkuKey: uniqueIndex("bundles_business_sku_normalized_key").on(table.businessId, table.skuNormalized),
  businessIdIdx: index("bundles_business_id_idx").on(table.businessId),
  retailPricePair: check("bundles_retail_price_pair", sql`(${table.currentRetailPriceMinor} is null) = (${table.currentRetailPriceCurrency} is null)`),
  technicianPricePair: check("bundles_technician_price_pair", sql`(${table.currentTechnicianPriceMinor} is null) = (${table.currentTechnicianPriceCurrency} is null)`),
  technicianPriceCurrencyFormat: check("bundles_technician_price_currency_format", sql`${table.currentTechnicianPriceCurrency} is null or ${table.currentTechnicianPriceCurrency} ~ '^[A-Z]{3}$'`),
  retailOperatingCurrency: check("bundles_retail_operating_currency", sql`${table.currentRetailPriceCurrency} is null or ${table.currentRetailPriceCurrency} = 'PHP'`),
  technicianOperatingCurrency: check("bundles_technician_operating_currency", sql`${table.currentTechnicianPriceCurrency} is null or ${table.currentTechnicianPriceCurrency} = 'PHP'`),
  nonnegativeRetailPrice: check("bundles_nonnegative_retail_price", sql`${table.currentRetailPriceMinor} is null or ${table.currentRetailPriceMinor} >= 0`),
  nonnegativeTechnicianPrice: check("bundles_nonnegative_technician_price", sql`${table.currentTechnicianPriceMinor} is null or ${table.currentTechnicianPriceMinor} >= 0`),
  sameCurrency: check("bundles_money_same_currency", sql`${table.currentRetailPriceCurrency} is null or ${table.currentTechnicianPriceCurrency} is null or ${table.currentRetailPriceCurrency} = ${table.currentTechnicianPriceCurrency}`),
  archiveRequiresInactive: check("bundles_archive_requires_inactive", sql`${table.archivedAt} is null or ${table.status} = 'INACTIVE'`),
}));

export const bundleComponents = pgTable("bundle_components", {
  id: uuid("id").primaryKey().defaultRandom(),
  businessId: uuid("business_id").notNull(),
  bundleId: uuid("bundle_id").notNull(),
  productId: uuid("product_id").notNull(),
  requiredQuantity: bigint("required_quantity", { mode: "bigint" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  bundleProductKey: unique("bundle_components_bundle_product_key").on(table.bundleId, table.productId),
  businessIdIdx: index("bundle_components_business_id_idx").on(table.businessId),
  productIdIdx: index("bundle_components_product_id_idx").on(table.productId),
  positiveRequirement: check("bundle_components_required_quantity_check", sql`${table.requiredQuantity} > 0`),
}));

export const productImages = pgTable("product_images", {
  id: uuid("id").primaryKey().defaultRandom(),
  businessId: uuid("business_id").notNull(),
  productId: uuid("product_id").notNull(),
  objectKey: text("object_key").notNull().unique(),
  contentType: text("content_type").notNull(),
  byteLength: bigint("byte_length", { mode: "bigint" }).notNull(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  sha256: varchar("sha256", { length: 64 }).notNull(),
  sortOrder: smallint("sort_order").notNull(),
  isPrimary: boolean("is_primary").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  productOrderKey: unique("product_images_product_sort_order_key").on(table.productId, table.sortOrder),
  onePrimary: uniqueIndex("product_images_one_primary_per_product").on(table.productId).where(sql`${table.isPrimary}`),
  businessIdIdx: index("product_images_business_id_idx").on(table.businessId),
  productIdIdx: index("product_images_product_id_idx").on(table.productId),
  slotRange: check("product_images_sort_order_check", sql`${table.sortOrder} between 0 and 7`),
}));

export const catalogPriceHistory = pgTable("catalog_price_history", {
  id: uuid("id").primaryKey().defaultRandom(),
  revision: bigint("revision", { mode: "bigint" }).generatedAlwaysAsIdentity(),
  businessId: uuid("business_id").notNull(),
  productId: uuid("product_id"),
  bundleId: uuid("bundle_id"),
  priceKind: catalogPriceKind("price_kind").notNull(),
  amountMinor: bigint("amount_minor", { mode: "bigint" }),
  currency: varchar("currency", { length: 3 }),
  changedBy: uuid("changed_by").notNull(),
  effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  businessTimeIdx: index("catalog_price_history_business_time_idx").on(table.businessId, table.effectiveAt, table.revision),
  productTimeIdx: index("catalog_price_history_product_time_idx").on(table.productId, table.effectiveAt, table.revision).where(sql`${table.productId} is not null`),
  bundleTimeIdx: index("catalog_price_history_bundle_time_idx").on(table.bundleId, table.effectiveAt, table.revision).where(sql`${table.bundleId} is not null`),
  nonnegativeAmount: check("catalog_price_history_amount_minor_check", sql`${table.amountMinor} is null or ${table.amountMinor} >= 0`),
}));

export const catalogSchema = {
  products,
  bundles,
  bundleComponents,
  productImages,
  catalogPriceHistory,
};

export type CatalogDatabaseSchema = typeof catalogSchema;
