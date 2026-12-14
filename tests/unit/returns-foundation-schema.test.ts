import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrations = [
  readFileSync("supabase/migrations/20260906000001_sprint_4_returns_refunds.sql", "utf8"),
  readFileSync("supabase/migrations/20260906000002_sprint_4_inventory_restock.sql", "utf8"),
].join("\n");

describe("Sprint 4A persistence contract", () => {
  it("persists tenant/location, target, lifecycle, audit, and exact-money fields", () => {
    expect(migrations).toContain("business_id uuid not null");
    expect(migrations).toContain("location_id uuid not null");
    expect(migrations).toContain("target_type public.order_item_target_type not null");
    expect(migrations).toContain("target_id uuid not null");
    expect(migrations).toContain("state in ('RECORDED','RECEIVED','INSPECTED')");
    expect(migrations).toContain("sellable_quantity::numeric+unsellable_quantity::numeric=quantity::numeric");
    expect(migrations).toContain("amount_currency varchar(3) not null check(amount_currency='PHP')");
    expect(migrations).toContain("refund_request_id uuid not null unique");
    expect(migrations).toContain("source_return_item_id uuid");
  });

  it("keeps the six downstream idempotency namespaces and Return restock source guards", () => {
    for (const namespace of [
      "sales.create-return",
      "sales.receive-return",
      "sales.inspect-return",
      "sales.request-refund",
      "sales.approve-refund",
      "sales.reject-refund",
    ]) expect(migrations).toContain(namespace);
    expect(migrations).toContain("stock_movements_return_source_shape");
    expect(migrations).toContain("stock_movements_source_return_item_business_fk");
    expect(migrations).toContain("HISTORICAL_BUNDLE_COMPONENTS_UNAVAILABLE");
  });
});
