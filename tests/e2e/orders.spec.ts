import { expect, test, type Page } from "@playwright/test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import postgres, { type Sql } from "postgres";

import { DrizzleCatalogRepositoryFactory } from "../../src/modules/catalog";
import { DrizzleInventoryRepositoryFactory, ReceiveStock } from "../../src/modules/inventory";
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

async function signIn(page: Page, email: string, password: string, workspace: string, heading: string) {
  const response = await page.goto(`/login?next=${encodeURIComponent(workspace)}`, {
    waitUntil: "domcontentloaded",
    timeout: 20_000,
  });
  if (!response?.ok()) throw new Error(`Orders login route failed: HTTP ${response?.status() ?? "no-response"}`);
  await expect(page.getByLabel("Email")).toBeVisible();
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(new RegExp(`${workspace.split("?")[0].replaceAll("/", "\\/")}\\?businessId=[^&]+&locationId=[^&]+`));
  await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
}

function resultRow(page: Page, name: string) {
  return page.locator(".wholesale-result-row").filter({ hasText: name });
}

async function addProduct(page: Page, name: string) {
  const row = resultRow(page, name);
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Add" }).click();
  const line = page.locator(".wholesale-draft-line").filter({ hasText: name });
  await expect(line).toBeVisible();
  return line;
}

function orderIdFromUrl(page: Page): string {
  const pathname = new URL(page.url()).pathname;
  const orderId = pathname.split("/").filter(Boolean).at(-1);
  if (!orderId) throw new Error(`Order ID was not present in ${page.url()}`);
  return orderId;
}

test.describe("Sprint 3G Orders, Wholesale UI, and later Payment acceptance", () => {
  const ownerEmail = `orders-owner-${randomUUID()}@example.test`;
  const ownerPassword = `Orders-${randomUUID()}!`;
  const cashierEmail = `orders-cashier-${randomUUID()}@example.test`;
  const cashierPassword = `Orders-${randomUUID()}!`;
  const businessId = asBusinessId(randomUUID());
  const locationId = asLocationId(randomUUID());
  const productId = randomUUID();
  // Deliberately share a UUID across Product and Bundle namespaces.
  const bundleId = productId;
  const componentId = randomUUID();
  const ownerWorkspace = `/orders?businessId=${businessId}&locationId=${locationId}`;
  const newWholesaleWorkspace = `/orders/new?businessId=${businessId}&locationId=${locationId}`;
  let ownerActor = asActorId("");
  let cashierActor = asActorId("");
  let ownerMembershipId = "";
  let admin: Sql | undefined;
  let supabase: SupabaseClient | undefined;
  let codOrderId = "";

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
      await receiveStock.execute({
        businessId,
        locationId,
        productId: productId as never,
        quantity: BigInt(20),
        idempotencyKey: `orders-e2e-seed-${productId}`,
      });
      await receiveStock.execute({
        businessId,
        locationId,
        productId: componentId as never,
        quantity: BigInt(40),
        idempotencyKey: `orders-e2e-seed-${componentId}`,
      });
    } finally {
      await runtime.close();
    }
  }

  async function openNewWholesale(page: Page, expectedBundleAvailability?: string) {
    await signIn(page, ownerEmail, ownerPassword, newWholesaleWorkspace, "New Wholesale Order");
    await expect(resultRow(page, "Wholesale Product")).toContainText("Available");
    await page.getByRole("tab", { name: "Bundles" }).click();
    const bundle = resultRow(page, "Wholesale Bundle");
    await expect(bundle).toContainText("Available");
    if (expectedBundleAvailability) await expect(bundle.locator(".wholesale-available strong")).toHaveText(expectedBundleAvailability);
    await page.getByRole("tab", { name: "Products" }).click();
  }

  async function fillProductLine(page: Page, price: string, discount = "") {
    const line = await addProduct(page, "Wholesale Product");
    await line.getByRole("textbox", { name: "Quantity" }).fill("1");
    await line.getByRole("textbox", { name: "Negotiated PHP / unit" }).fill(price);
    await line.getByRole("textbox", { name: "Fixed discount / unit" }).fill(discount);
    return line;
  }

  test.beforeAll(async () => {
    const supabaseUrl = process.env.SUPABASE_URL;
    const secretKey = process.env.SUPABASE_SECRET_KEY;
    const databaseUrl = process.env.DATABASE_URL;
    if (!supabaseUrl || !secretKey || !databaseUrl) throw new Error("Orders E2E environment is not configured");

    supabase = createClient(supabaseUrl, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const owner = await supabase.auth.admin.createUser({ email: ownerEmail, password: ownerPassword, email_confirm: true });
    const cashier = await supabase.auth.admin.createUser({ email: cashierEmail, password: cashierPassword, email_confirm: true });
    if (owner.error || !owner.data.user) throw owner.error ?? new Error("Orders E2E Owner was not created");
    if (cashier.error || !cashier.data.user) throw cashier.error ?? new Error("Orders E2E Cashier was not created");
    ownerActor = asActorId(owner.data.user.id);
    cashierActor = asActorId(cashier.data.user.id);
    admin = postgres(databaseUrl, { max: 2, connect_timeout: 5 });

    await admin.begin(async (transaction) => {
      await transaction.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [ownerActor]);
      await transaction.unsafe(
        "insert into public.businesses (id, name, created_by) values ($1::uuid, 'Orders E2E Business', $2::uuid)",
        [businessId, ownerActor],
      );
      await transaction.unsafe(
        `insert into public.business_memberships (business_id, user_id, role, is_active)
         values ($1::uuid, $2::uuid, 'OWNER', true), ($1::uuid, $3::uuid, 'CASHIER', true)`,
        [businessId, ownerActor, cashierActor],
      );
      await transaction.unsafe(
        "insert into public.locations (id, business_id, name, is_active) values ($1::uuid, $2::uuid, 'Main Orders Counter', true)",
        [locationId, businessId],
      );
      await transaction.unsafe(
        `insert into public.products (
           id, business_id, sku, sku_normalized, name, category, status,
           current_cost_minor, current_cost_currency,
           current_retail_price_minor, current_retail_price_currency,
           current_technician_price_minor, current_technician_price_currency
         ) values
           ($1::uuid, $2::uuid, 'WH-PRODUCT', 'wh-product', 'Wholesale Product', 'E2E', 'ACTIVE', 500, 'PHP', 1200, 'PHP', 900, 'PHP'),
           ($3::uuid, $2::uuid, 'WH-COMPONENT', 'wh-component', 'Wholesale Component', 'E2E', 'ACTIVE', 200, 'PHP', 400, 'PHP', null, null)`,
        [productId, businessId, componentId],
      );
      await transaction.unsafe(
        `insert into public.bundles (
           id, business_id, sku, sku_normalized, name, status,
           current_retail_price_minor, current_retail_price_currency,
           current_technician_price_minor, current_technician_price_currency
         ) values ($1::uuid, $2::uuid, 'WH-SET', 'wh-set', 'Wholesale Bundle', 'ACTIVE', 2000, 'PHP', null, null)`,
        [bundleId, businessId],
      );
      await transaction.unsafe(
        `insert into public.bundle_components (business_id, bundle_id, product_id, required_quantity)
         values ($1::uuid, $2::uuid, $3::uuid, 2)`,
        [businessId, bundleId, componentId],
      );
    });

    const memberships = await admin`
      select id::text, user_id::text
        from public.business_memberships
       where business_id = ${businessId}::uuid
    `;
    ownerMembershipId = String(memberships.find((row) => row.user_id === ownerActor)?.id ?? "");
    if (!ownerMembershipId) throw new Error("Orders E2E Owner membership was not created");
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
      if (supabase && cashierActor) await supabase.auth.admin.deleteUser(cashierActor);
    }
  });

  test("owner creates a transient negotiated COD Wholesale Order and sees derived Bundle Available", async ({ page }) => {
    await openNewWholesale(page, "20");
    await fillProductLine(page, "10.00", "0.50");
    await expect(page.locator(".wholesale-total-review")).toContainText("PHP 9.50");
    await expect(page.getByText("no deferred Payment is created", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "Reserve Wholesale Order" }).click();
    await expect(page).toHaveURL(/\/orders\/[0-9a-f-]+\?businessId=/);
    codOrderId = orderIdFromUrl(page);
    await expect(page.getByRole("heading", { name: codOrderId })).toBeVisible();
    await expect(page.getByText("Reserved", { exact: true })).toBeVisible();
    await expect(page.locator(".order-summary-grid")).toContainText("PHP 9.50");
    await expect(page.getByRole("heading", { name: "Record actual Payment" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Payment History" })).toBeVisible();
    await expect(page.getByText("No actual Payment has been applied to this Order.", { exact: true })).toBeVisible();

    await page.goto(ownerWorkspace);
    await page.getByLabel("Search by Order ID").fill(codOrderId);
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page.getByRole("link", { name: `Open Order ${codOrderId} details` })).toBeVisible();
  });

  test("owner records partial and final actual Payments across fulfillment", async ({ page }) => {
    if (!codOrderId) throw new Error("COD Order was not created by the preceding acceptance test");
    await signIn(page, ownerEmail, ownerPassword, ownerWorkspace, "Orders");
    await page.goto(`/orders/${codOrderId}?businessId=${businessId}&locationId=${locationId}`);
    await expect(page.getByRole("heading", { name: codOrderId })).toBeVisible();
    await page.getByLabel("Applied amount").fill("3.00");
    await page.getByLabel("External reference").fill("cod-deposit");
    await page.getByRole("button", { name: "Record Payment" }).click();
    await expect(page.getByText("PHP 3.00 · Cash", { exact: true })).toBeVisible();
    await expect(page.getByText("Partially paid", { exact: true })).toBeVisible();
    await expect(page.locator(".order-summary-grid")).toContainText("PHP 6.50");

    await page.getByRole("button", { name: "Fulfill Order" }).click();
    const dialog = page.getByRole("dialog", { name: "Fulfill this Wholesale Order?" });
    await dialog.getByRole("button", { name: "Fulfill Order" }).click();
    await expect(page.getByText("Fulfilled", { exact: true })).toBeVisible();

    await page.getByLabel("Applied amount").fill("6.50");
    await page.getByRole("button", { name: "Record Payment" }).click();
    await expect(page.getByText("PHP 6.50 · Cash", { exact: true })).toBeVisible();
    await expect(page.locator(".order-detail-badges").getByText("Paid", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Record actual Payment" })).toHaveCount(0);
  });

  test("owner creates PAY_NOW with one exact initial actual Payment", async ({ page }) => {
    await openNewWholesale(page);
    await fillProductLine(page, "20.00");
    await page.getByLabel("Terms").selectOption("PAY_NOW");
    const amount = page.getByLabel("Applied amount");
    await expect(amount).toHaveValue("20.00");
    await expect(page.getByRole("button", { name: "Reserve Wholesale Order" })).toBeEnabled();
    await page.getByRole("button", { name: "Reserve Wholesale Order" }).click();
    const orderId = orderIdFromUrl(page);
    await expect(page.getByRole("heading", { name: orderId })).toBeVisible();
    await expect(page.locator(".order-detail-badges").getByText("Paid", { exact: true })).toBeVisible();
    await expect(page.getByText("PHP 20.00 · Cash", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Record actual Payment" })).toHaveCount(0);
  });

  test("owner cancellation retains actual Payment history and closes lifecycle actions", async ({ page }) => {
    await openNewWholesale(page);
    await fillProductLine(page, "15.00");
    await page.getByLabel("Applied amount").fill("5.00");
    await page.getByLabel("External reference").fill("cancelled-order-receipt");
    await page.getByRole("button", { name: "Reserve Wholesale Order" }).click();
    const orderId = orderIdFromUrl(page);
    await expect(page.getByRole("heading", { name: orderId })).toBeVisible();
    await page.getByRole("button", { name: "Cancel Order" }).click();
    const dialog = page.getByRole("dialog", { name: "Cancel this Wholesale Order?" });
    await dialog.getByRole("button", { name: "Cancel Order" }).click();
    await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(page.getByText("PHP 5.00 · Cash", { exact: true })).toBeVisible();
    await expect(page.getByText("retained its actual Payment history", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Fulfill Order" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel Order" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Record actual Payment" })).toHaveCount(0);
  });

  test("Cashier can read the Order projection but cannot see cost or Wholesale controls", async ({ page }) => {
    if (!codOrderId) throw new Error("COD Order was not created by the preceding acceptance test");
    await signIn(page, cashierEmail, cashierPassword, ownerWorkspace, "Orders");
    await expect(page.getByRole("link", { name: "New Wholesale Order" })).toHaveCount(0);
    await page.goto(`/orders/${codOrderId}?businessId=${businessId}&locationId=${locationId}`);
    await expect(page.getByRole("heading", { name: codOrderId })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Order Items" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Cost / unit" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Record actual Payment" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Fulfill Order" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel Order" })).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(/Cost ref\.|acquisition cost|COGS|margin|profit/i);
  });

  test("rejects a forged Business selection for the active tenant", async ({ page }) => {
    await signIn(page, ownerEmail, ownerPassword, ownerWorkspace, "Orders");
    await page.goto(`/orders?businessId=${randomUUID()}&locationId=${locationId}`);
    await expect(page.locator("section[role='alert']")).toContainText("Orders unavailable");
    await expect(page.getByRole("link", { name: "New Wholesale Order" })).toHaveCount(0);
  });
});
