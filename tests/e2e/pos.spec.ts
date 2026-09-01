import { expect, test, type Page } from "@playwright/test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import postgres, { type Sql } from "postgres";

import {
  DrizzleInventoryRepositoryFactory,
  ReceiveStock,
} from "../../src/modules/inventory";
import { DrizzleCatalogRepositoryFactory } from "../../src/modules/catalog";
import type { ExecutionContext } from "../../src/shared/primitives/execution-context";
import {
  asActorId,
  asBusinessId,
  asLocationId,
  asMembershipId,
} from "../../src/shared/primitives/identifiers";
import { createVerifiedRuntimeDatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

test.describe.configure({ mode: "serial" });

async function signIn(page: Page, email: string, password: string, workspace: string) {
  const response = await page.goto(`/login?next=${encodeURIComponent(workspace)}`, {
    waitUntil: "domcontentloaded",
    timeout: 20_000,
  });
  if (!response?.ok()) throw new Error(`POS login route failed: HTTP ${response?.status() ?? "no-response"}`);
  await expect(page.getByLabel("Email")).toBeVisible();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/pos\?businessId=[^&]+&locationId=[^&]+/);
  await expect(page.getByRole("heading", { name: "Point of sale" })).toBeVisible();
}

function resultRow(page: Page, name: string) {
  return page.locator(".pos-result-row").filter({ hasText: name });
}

async function search(page: Page, value: string) {
  const input = page.getByPlaceholder("Search by product name or SKU…");
  await input.fill(value);
  return input;
}

test.describe("Sprint 3E Physical Store POS acceptance", () => {
  const ownerEmail = `pos-owner-${randomUUID()}@example.test`;
  const ownerPassword = `POS-${randomUUID()}!`;
  const managerEmail = `pos-manager-${randomUUID()}@example.test`;
  const managerPassword = `POS-${randomUUID()}!`;
  const cashierEmail = `pos-cashier-${randomUUID()}@example.test`;
  const cashierPassword = `POS-${randomUUID()}!`;
  const businessId = asBusinessId(randomUUID());
  const locationId = asLocationId(randomUUID());
  const retailProductId = randomUUID();
  // Deliberately share a UUID across the Product and Bundle namespaces.
  const bundleId = retailProductId;
  const technicianProductId = randomUUID();
  const discountProductId = randomUUID();
  const staleProductId = randomUUID();
  const limitedProductId = randomUUID();
  const doubleSubmitProductId = randomUUID();
  let ownerActor = asActorId("");
  let managerActor = asActorId("");
  let cashierActor = asActorId("");
  let ownerMembershipId = "";
  let admin: Sql | undefined;
  let supabase: SupabaseClient | undefined;

  const workspace = `/pos?businessId=${businessId}&locationId=${locationId}`;

  async function countOrdersForProduct(productId: string): Promise<number> {
    if (!admin) throw new Error("POS E2E admin connection is not initialized");
    const rows = await admin`
      select count(*)::int as count
      from public.order_items
      where business_id = ${businessId}::uuid
        and target_type = 'PRODUCT'
        and target_id = ${productId}::uuid
    `;
    return Number(rows[0]?.count ?? 0);
  }

  async function seedStock(): Promise<void> {
    const runtime = await createVerifiedRuntimeDatabaseConnection();
    try {
      const context: ExecutionContext = {
        actorId: ownerActor,
        businessId,
        locationId,
        membershipId: asMembershipId(ownerMembershipId),
        role: "OWNER",
      };
      const receiveStock = new ReceiveStock(
        { getExecutionContext: async () => context },
        new DrizzleTransactionManager(runtime),
        new DrizzleInventoryRepositoryFactory(),
        new DrizzleCatalogRepositoryFactory(),
      );
      for (const [productId, quantity] of [
        [retailProductId, 20],
        [technicianProductId, 20],
        [discountProductId, 20],
        [staleProductId, 10],
        [limitedProductId, 1],
        [doubleSubmitProductId, 10],
      ] as const) {
        await receiveStock.execute({
          businessId,
          locationId,
          productId: productId as never,
          quantity: BigInt(quantity),
          idempotencyKey: `pos-e2e-seed-${productId}`,
        });
      }
    } finally {
      await runtime.close();
    }
  }

  test.beforeAll(async () => {
    const supabaseUrl = process.env.SUPABASE_URL;
    const secretKey = process.env.SUPABASE_SECRET_KEY;
    const databaseUrl = process.env.DATABASE_URL;
    if (!supabaseUrl || !secretKey || !databaseUrl) throw new Error("POS E2E environment is not configured");

    supabase = createClient(supabaseUrl, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const owner = await supabase.auth.admin.createUser({ email: ownerEmail, password: ownerPassword, email_confirm: true });
    const manager = await supabase.auth.admin.createUser({ email: managerEmail, password: managerPassword, email_confirm: true });
    const cashier = await supabase.auth.admin.createUser({ email: cashierEmail, password: cashierPassword, email_confirm: true });
    if (owner.error || !owner.data.user) throw owner.error ?? new Error("POS Owner was not created");
    if (manager.error || !manager.data.user) throw manager.error ?? new Error("POS Manager was not created");
    if (cashier.error || !cashier.data.user) throw cashier.error ?? new Error("POS Cashier was not created");
    ownerActor = asActorId(owner.data.user.id);
    managerActor = asActorId(manager.data.user.id);
    cashierActor = asActorId(cashier.data.user.id);
    admin = postgres(databaseUrl, { max: 2, connect_timeout: 5 });

    await admin.begin(async (transaction) => {
      await transaction.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActor]);
      await transaction.unsafe(
        "insert into public.businesses (id, name, created_by) values ($1::uuid, 'POS E2E Business', $2::uuid)",
        [businessId, ownerActor],
      );
      await transaction.unsafe(
        `insert into public.business_memberships (business_id, user_id, role, is_active)
         values
           ($1::uuid, $2::uuid, 'OWNER', true),
           ($1::uuid, $3::uuid, 'MANAGER', true),
           ($1::uuid, $4::uuid, 'CASHIER', true)`,
        [businessId, ownerActor, managerActor, cashierActor],
      );
      await transaction.unsafe(
        "insert into public.locations (id, business_id, name, is_active) values ($1::uuid, $2::uuid, 'Main POS Counter', true)",
        [locationId, businessId],
      );
      for (const product of [
        [retailProductId, "POS-RETAIL", "POS Retail Product", 600, 12500, 10000],
        [technicianProductId, "POS-TECH", "POS Technician Product", 400, 15000, 8000],
        [discountProductId, "POS-DISCOUNT", "POS Discount Product", 500, 10000, 8000],
        [staleProductId, "POS-STALE", "POS Stale Product", 600, 12000, 9000],
        [limitedProductId, "POS-LIMITED", "POS Limited Product", 2500, 5000, null],
        [doubleSubmitProductId, "POS-DOUBLE", "POS Double Submit Product", 3000, 7000, null],
      ] as const) {
        await transaction.unsafe(
          `insert into public.products (
             id, business_id, sku, sku_normalized, name, category, status,
             current_cost_minor, current_cost_currency,
             current_retail_price_minor, current_retail_price_currency,
             current_technician_price_minor, current_technician_price_currency
           ) values ($1::uuid, $2::uuid, $3, $4, $5, 'E2E', 'ACTIVE', $6, 'PHP', $7, 'PHP', $8, $9)`,
          [product[0], businessId, product[1], product[1].toLowerCase(), product[2], product[3], product[4], product[5], product[5] === null ? null : "PHP"],
        );
      }
      await transaction.unsafe(
        `insert into public.bundles (
           id, business_id, sku, sku_normalized, name, status,
           current_retail_price_minor, current_retail_price_currency,
           current_technician_price_minor, current_technician_price_currency
         ) values ($1::uuid, $2::uuid, 'POS-BUNDLE', 'pos-bundle', 'POS Retail Bundle', 'ACTIVE', 20000, 'PHP', null, null)`,
        [bundleId, businessId],
      );
      await transaction.unsafe(
        `insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
         values ($1::uuid, $2::uuid, $3::uuid, 1)`,
        [businessId, bundleId, technicianProductId],
      );
    });

    const memberships = await admin`
      select id::text, user_id::text
      from public.business_memberships
      where business_id = ${businessId}::uuid
    `;
    ownerMembershipId = String(memberships.find((row) => row.user_id === ownerActor)?.id ?? "");
    if (!ownerMembershipId) throw new Error("POS Owner membership was not created");
    await seedStock();
  });

  test.afterAll(async () => {
    try {
      if (admin) {
        await admin`delete from public.stock_reservations where business_id = ${businessId}::uuid`;
        await admin`delete from public.outbox_events where business_id = ${businessId}::uuid`;
        await admin`delete from public.stock_movements where business_id = ${businessId}::uuid`;
        await admin`delete from public.idempotency_records where business_id = ${businessId}::uuid`;
        await admin`delete from public.inventory_positions where business_id = ${businessId}::uuid`;
        await admin`delete from public.businesses where id = ${businessId}::uuid`;
      }
    } finally {
      await admin?.end({ timeout: 5 });
      if (supabase && ownerActor) await supabase.auth.admin.deleteUser(ownerActor);
      if (supabase && managerActor) await supabase.auth.admin.deleteUser(managerActor);
      if (supabase && cashierActor) await supabase.auth.admin.deleteUser(cashierActor);
    }
  });

  test("covers Cashier Retail cash checkout, payment model, and transient cart", async ({ page }) => {
    await signIn(page, cashierEmail, cashierPassword, workspace);
    const input = await search(page, "POS-RETAIL");
    const row = resultRow(page, "POS Retail Product");
    await expect(row).toContainText("PHP 125.00");
    await expect(row).toContainText("Available");
    await row.getByRole("button", { name: "Add POS Retail Product to sale" }).click();
    await expect(page.locator(".pos-tier-field select")).toHaveValue("RETAIL");
    await expect(page.getByRole("radio")).toHaveCount(5);
    await expect(page.getByRole("radio", { name: "Cash", exact: true })).toBeChecked();
    await expect(page.locator(".pos-payment-panel")).not.toContainText(/COD|CREDIT_AR|Payment terms/i);
    await expect(page.getByLabel(/discount per unit/i)).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(/acquisition cost|COGS|margin|profit/i);
    await input.fill("POS-RETAIL");
    await page.getByLabel("Cash tendered").fill("200");
    await expect(page.locator(".pos-change-preview")).toContainText("PHP 75.00");
    await page.getByRole("button", { name: "Complete sale", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Sale completed" })).toBeVisible();
    await expect(page.locator(".pos-confirmation-list")).toContainText("PHP 125.00");
    await expect(page.locator(".pos-confirmation-list")).toContainText("Outstanding");
    await expect(page.locator(".pos-confirmation-list")).toContainText("PHP 0.00");
    await page.getByRole("button", { name: "New Sale" }).click();
    await expect(page.getByText("No items in this sale")).toBeVisible();
  });

  test("completes a Cashier Technician sale without discount or Manager approval", async ({ page }) => {
    await signIn(page, cashierEmail, cashierPassword, workspace);
    await search(page, "POS-TECH");
    const row = resultRow(page, "POS Technician Product");
    await row.getByRole("button", { name: "Add POS Technician Product to sale" }).click();
    const tier = page.getByLabel("POS Technician Product price tier");
    await tier.selectOption("TECHNICIAN");
    await expect(tier).toHaveValue("TECHNICIAN");
    await expect(page.locator(".pos-cart-line-total")).toContainText("PHP 80.00 each");
    await expect(page.locator("body")).not.toContainText(/Manager approval|discount per unit/i);
    await page.getByLabel("Cash tendered").fill("80");
    await page.getByRole("button", { name: "Complete sale", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Sale completed" })).toBeVisible();
    await expect(page.locator(".pos-confirmation-list")).toContainText("PHP 80.00");
  });

  test("searches Bundles, preserves typed identity, and applies an Owner fixed-PHP discount", async ({ page }) => {
    await signIn(page, ownerEmail, ownerPassword, workspace);
    await page.getByRole("tab", { name: "Bundles" }).click();
    await search(page, "POS-BUNDLE");
    const bundle = resultRow(page, "POS Retail Bundle");
    await expect(bundle).toBeVisible();
    await bundle.getByRole("button", { name: "Add POS Retail Bundle to sale" }).click();
    await page.getByRole("tab", { name: "Products" }).click();
    await search(page, "POS-RETAIL");
    await resultRow(page, "POS Retail Product").getByRole("button", { name: "Add POS Retail Product to sale" }).click();
    await expect(page.locator(".pos-cart-line")).toHaveCount(2);
    await page.getByRole("button", { name: "Remove POS Retail Bundle from sale" }).click();
    await expect(page.locator(".pos-cart-line")).toHaveCount(1);
    await page.getByRole("textbox", { name: "POS Retail Product quantity", exact: true }).fill("2");
    await page.getByLabel("POS Retail Product discount per unit").fill("0.10");
    await expect(page.locator(".pos-cart-line-total")).toContainText("PHP 124.90 each");
    await expect(page.locator(".pos-cart-line-total")).toContainText("PHP 249.80");
    await expect(page.locator(".pos-cart-panel")).not.toContainText(/percentage|%/i);
    await page.getByLabel("Cash tendered").fill("249.80");
    await page.getByRole("button", { name: "Complete sale", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Sale completed" })).toBeVisible();
    await expect(page.locator(".pos-confirmation-list")).toContainText("PHP 249.80");
    await expect(page.locator(".pos-confirmed-lines")).toContainText("Discount PHP 0.10 / unit");
  });

  test("rejects a stale price without auto-resubmit and keeps the cart for review", async ({ page }) => {
    await signIn(page, cashierEmail, cashierPassword, workspace);
    await search(page, "POS-STALE");
    const row = resultRow(page, "POS Stale Product");
    await expect(row).toContainText("PHP 120.00");
    await row.getByRole("button", { name: "Add POS Stale Product to sale" }).click();
    await page.getByLabel("Cash tendered").fill("120");
    if (!admin) throw new Error("POS E2E admin connection is not initialized");
    await admin.begin(async (transaction) => {
      await transaction.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActor]);
      await transaction.unsafe(
        "update public.products set current_retail_price_minor = 13000, current_retail_price_currency = 'PHP' where id = $1::uuid and business_id = $2::uuid",
        [staleProductId, businessId],
      );
    });
    await page.getByRole("button", { name: "Complete sale", exact: true }).click();
    await expect(page.locator(".pos-checkout-feedback")).toContainText("Price changed");
    await expect(page.getByRole("heading", { name: "Sale completed" })).toHaveCount(0);
    await expect(page.locator(".pos-cart-line")).toHaveCount(1);
    await expect(page.locator(".pos-line-review")).toContainText("PHP 130.00");
    await expect(page.getByRole("button", { name: "Review & update line" })).toBeVisible();
    expect(await countOrdersForProduct(staleProductId)).toBe(0);
  });

  test("maps insufficient Available clearly, refreshes stock, and preserves the cart", async ({ page }) => {
    await signIn(page, cashierEmail, cashierPassword, workspace);
    await search(page, "POS-LIMITED");
    await resultRow(page, "POS Limited Product").getByRole("button", { name: "Add POS Limited Product to sale" }).click();
    await expect(page.getByLabel("POS Limited Product price tier").locator("option[value='TECHNICIAN']")).toHaveAttribute("disabled", "");
    await page.getByLabel("Cash tendered").fill("50");
    if (!admin) throw new Error("POS E2E admin connection is not initialized");
    await admin.unsafe(
      "update public.inventory_positions set on_hand_quantity = 0 where business_id = $1::uuid and product_id = $2::uuid and location_id = $3::uuid",
      [businessId, limitedProductId, locationId],
    );
    try {
      await page.getByRole("button", { name: "Complete sale", exact: true }).click();
      await expect(page.locator(".pos-checkout-feedback")).toContainText("Available stock changed");
      await expect(page.getByRole("heading", { name: "Sale completed" })).toHaveCount(0);
      await expect(page.locator(".pos-cart-line")).toHaveCount(1);
      await expect(page.locator(".pos-line-warning")).toContainText("Available 0");
      await expect(resultRow(page, "POS Limited Product").locator(".pos-availability").getByText("No Available stock", { exact: true })).toBeVisible();
      expect(await countOrdersForProduct(limitedProductId)).toBe(0);
    } finally {
      await admin.unsafe(
        "update public.inventory_positions set on_hand_quantity = 1 where business_id = $1::uuid and product_id = $2::uuid and location_id = $3::uuid",
        [businessId, limitedProductId, locationId],
      );
    }
  });

  test("keeps the pending submit disabled and collapses a repeated click to one sale", async ({ page }) => {
    await signIn(page, cashierEmail, cashierPassword, workspace);
    await search(page, "POS-DOUBLE");
    await resultRow(page, "POS Double Submit Product").getByRole("button", { name: "Add POS Double Submit Product to sale" }).click();
    await page.getByLabel("Cash tendered").fill("70");
    await page.route("**/pos*", async (route) => {
      if (route.request().method() === "POST") await new Promise<void>((resolve) => setTimeout(resolve, 750));
      await route.continue();
    });
    const before = await countOrdersForProduct(doubleSubmitProductId);
    await page.getByRole("button", { name: "Complete sale", exact: true }).dblclick({ delay: 25 });
    await expect(page.getByRole("button", { name: "Completing sale…" })).toBeDisabled();
    await expect(page.getByRole("heading", { name: "Sale completed" })).toBeVisible({ timeout: 20_000 });
    await page.unroute("**/pos*");
    expect(await countOrdersForProduct(doubleSubmitProductId)).toBe(before + 1);
  });

  test("fails closed for a forged Business selection", async ({ page }) => {
    await signIn(page, cashierEmail, cashierPassword, workspace);
    await page.goto(`/pos?businessId=${randomUUID()}&locationId=${locationId}`);
    await expect(page.locator("section[role='alert']")).toContainText("POS data could not be loaded");
    await expect(page.getByRole("button", { name: "Complete sale", exact: true })).toHaveCount(0);
  });
});
