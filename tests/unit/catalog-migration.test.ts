import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migrationPath = resolve(
  process.cwd(),
  "supabase/migrations/20260825000000_sprint_3_catalog_pricing.sql",
);

describe("Sprint 3 Catalog pricing migration", () => {
  it("preserves legacy Product and Bundle default-price facts as Retail", () => {
    const migration = readFileSync(migrationPath, "utf8");

    const historyTextConversion = migration.indexOf(
      "alter column price_kind type text using price_kind::text",
    );
    const productMapping = migration.indexOf(
      "when 'PRODUCT_DEFAULT_PRICE' then 'PRODUCT_RETAIL_PRICE'",
    );
    const bundleMapping = migration.indexOf(
      "when 'BUNDLE_DEFAULT_PRICE' then 'BUNDLE_RETAIL_PRICE'",
    );
    const enumRecreation = migration.indexOf("drop type public.catalog_price_kind;");
    const historyEnumConversion = migration.indexOf(
      "alter column price_kind type public.catalog_price_kind",
    );

    expect(historyTextConversion).toBeGreaterThanOrEqual(0);
    expect(productMapping).toBeGreaterThan(historyTextConversion);
    expect(bundleMapping).toBeGreaterThan(productMapping);
    expect(enumRecreation).toBeGreaterThan(bundleMapping);
    expect(historyEnumConversion).toBeGreaterThan(enumRecreation);
    expect(migration).toContain(
      "rename column current_default_price_minor to current_retail_price_minor",
    );
    expect(migration).toContain(
      "rename column current_default_price_currency to current_retail_price_currency",
    );
    expect(migration).toContain("'PRODUCT_RETAIL_PRICE'");
    expect(migration).toContain("'BUNDLE_RETAIL_PRICE'");
  });
});
