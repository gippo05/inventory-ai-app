import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import postgres, { type Sql } from "postgres";

import {
  DrizzleInventoryRepositoryFactory,
  ReceiveStock,
} from "../../src/modules/inventory";
import { asProductId, DrizzleCatalogRepositoryFactory } from "../../src/modules/catalog";
import {
  asActorId,
  asBusinessId,
  asLocationId,
  asMembershipId,
} from "../../src/shared/primitives/identifiers";
import { createVerifiedRuntimeDatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

async function signIn(page: Page, email: string, password: string, workspace: string) {
  await page.goto(`/login?next=${encodeURIComponent(workspace)}`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/businessId=/u);
  await expect(page.getByRole("heading", { name: "Products & bundles" })).toBeVisible();
}

test.describe("Sprint 2 independent inventory E2E", () => {
  const email = `sprint-2-independent-qa-${randomUUID()}@example.test`;
  const password = `Inventory-${randomUUID()}!`;
  const businessId = asBusinessId(randomUUID());
  const locationId = asLocationId(randomUUID());
  const productId = randomUUID();
  let actorId = asActorId("");
  let membershipId = "";
  let admin: Sql;
  let supabase: SupabaseClient;

  test.beforeAll(async () => {
    const supabaseUrl = process.env.SUPABASE_URL;
    const secretKey = process.env.SUPABASE_SECRET_KEY;
    const databaseUrl = process.env.DATABASE_URL;
    if (!supabaseUrl || !secretKey || !databaseUrl) throw new Error("Sprint 2 QA E2E environment is not configured");
    supabase = createClient(supabaseUrl, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const created = await supabase.auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error || !created.data.user) throw created.error ?? new Error("Sprint 2 QA E2E user was not created");
    actorId = asActorId(created.data.user.id);
    admin = postgres(databaseUrl, { max: 1, connect_timeout: 5 });
    await admin.begin(async (transaction) => {
      await transaction.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      await transaction.unsafe(
        "insert into public.businesses (id, name, created_by) values ($1::uuid, 'Sprint 2 QA E2E', $2::uuid)",
        [businessId, actorId],
      );
      await transaction.unsafe(
        "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'OWNER')",
        [businessId, actorId],
      );
      await transaction.unsafe(
        "insert into public.locations (id, business_id, name, is_active) values ($1::uuid, $2::uuid, 'Main', true)",
        [locationId, businessId],
      );
      await transaction.unsafe(
        `insert into public.products (id, business_id, sku, sku_normalized, name, category, status)
         values ($1::uuid, $2::uuid, 'QA-E2E-STOCK', 'qa-e2e-stock', 'QA E2E Stock', 'QA', 'ACTIVE')`,
        [productId, businessId],
      );
    });
    const membership = await admin`
      select id from public.business_memberships
      where business_id = ${businessId}::uuid and user_id = ${actorId}::uuid
    `;
    membershipId = String(membership[0]?.id ?? "");

    const runtime = await createVerifiedRuntimeDatabaseConnection();
    try {
      const transactions = new DrizzleTransactionManager(runtime);
      const contexts = {
        getExecutionContext: () => Promise.resolve({
          actorId,
          businessId,
          locationId,
          membershipId: asMembershipId(membershipId),
          role: "OWNER" as const,
        }),
      };
      const receiveStock = new ReceiveStock(
        contexts,
        transactions,
        new DrizzleInventoryRepositoryFactory(),
        new DrizzleCatalogRepositoryFactory(),
      );
      await receiveStock.execute({
        businessId,
        locationId,
        productId: asProductId(productId),
        quantity: BigInt(10),
        idempotencyKey: "qa-e2e-receive",
      });
    } finally {
      await runtime.close();
    }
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
      if (admin) await admin.end({ timeout: 5 });
      if (actorId) await supabase.auth.admin.deleteUser(actorId);
    }
  });

  test("renders authoritative ReceiveStock state and movement history", async ({ page }) => {
    const workspace = `/?businessId=${businessId}&locationId=${locationId}`;
    await signIn(page, email, password, workspace);
    await page.goto(`/inventory?businessId=${businessId}&locationId=${locationId}`);
    await expect(page.getByRole("heading", { name: "Stock truth & commitments" })).toBeVisible();
    const row = page.getByRole("row", { name: /QA E2E Stock/u });
    await expect(row).toContainText("10");
    await expect(row).toContainText("0");
    await expect(page.getByText("Received", { exact: true })).toBeVisible();
  });

  test("navigates from Catalog to the selected Inventory workspace", async ({ page }) => {
    const workspace = `/?businessId=${businessId}&locationId=${locationId}`;
    await signIn(page, email, password, workspace);
    await page.getByRole("link", { name: "Inventory", exact: true }).click();
    await expect(page).toHaveURL(/\/inventory\?businessId=[^&]+&locationId=[^&]+$/u);
    await expect(page.locator("section[role='alert']")).toHaveCount(0);
    await expect(page.getByRole("row", { name: /QA E2E Stock/u })).toBeVisible();
  });
});
