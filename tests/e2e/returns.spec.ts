import { expect, test, type Page } from "@playwright/test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import { ReturnsFixture, type ReturnTenant } from "../integration/fixtures/returns-fixture";

test.describe.configure({ mode: "serial" });
test.describe("Sprint 4 Returns and independent refunds", () => {
  let fixture: ReturnsFixture | undefined;
  const password = `Returns-${randomUUID()}!`;
  const emails = { OWNER: `return-owner-${randomUUID()}@example.test`, CASHIER: `return-cashier-${randomUUID()}@example.test` };
  let adminAuth: SupabaseClient;
  let tenant: ReturnTenant;
  let orderId = ""; let returnPath = ""; let scope = "";
  async function login(page: Page, role: "OWNER" | "CASHIER", destination: string) {
    await page.goto(`/login?next=${encodeURIComponent(destination)}`);
    await page.getByLabel("Email").fill(emails[role]);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(destination.split("?")[0].replaceAll("/", "\\/") + "\\?businessId=", "u"));
    await expect(page.getByRole("heading", { name: /^(Returns|Return detail)$/u })).toBeVisible();
  }
  function activeFixture(): ReturnsFixture {
    if (!fixture) throw new Error("Returns E2E fixture is not initialized");
    return fixture;
  }
  test.beforeAll(async () => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY || !databaseUrl) throw new Error("Local Returns E2E auth configuration unavailable");
    adminAuth = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    fixture = new ReturnsFixture(databaseUrl);
    await fixture.start();
    const e2eActors: Partial<Record<"OWNER" | "CASHIER", string>> = {};
    for (const role of ["OWNER", "CASHIER"] as const) {
      const result = await adminAuth.auth.admin.createUser({ email: emails[role], password, email_confirm: true });
      if (result.error || !result.data.user) throw result.error ?? new Error("E2E actor unavailable");
      e2eActors[role] = result.data.user.id;
    }
    tenant = await fixture.tenant(e2eActors);
    orderId = (await tenant.sold(BigInt(3))).orderId;
    scope = `businessId=${tenant.businessId}&locationId=${tenant.locationId}`;
  });
  test.afterAll(async () => {
    await fixture?.close();
  });
  test("Cashier records and receives fixed quantities and requests a refund without financial or restock authority", async ({ page }) => {
    await login(page, "CASHIER", `/returns?${scope}&orderId=${orderId}`);
    await expect(page.getByRole("columnheader", { name: "Already returned" })).toBeVisible();
    await page.getByLabel("Return quantity for RETURN-A").fill("3");
    await page.getByLabel("Return reason", { exact: true }).fill("Three units returned; one damaged.");
    await page.getByRole("button", { name: "Record Return", exact: true }).click();
    await expect(page).toHaveURL(/\/returns\/[0-9a-f-]+\?businessId=/u);
    returnPath = `${new URL(page.url()).pathname}?${scope}`;
    await page.getByRole("button", { name: "Receive all 3 units" }).click();
    await expect(page.getByText("Awaiting Owner or Manager inspection.", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Inspect RETURN-A" })).toHaveCount(0);
    await page.getByLabel("Refund amount (PHP)").fill("15.00");
    await page.getByLabel("Refund reason", { exact: true }).fill("Agreed partial refund");
    await page.getByRole("button", { name: "Request refund", exact: true }).click();
    await expect(page.locator(".returns-refund-request")).toContainText("Pending");
    await expect(page.getByRole("button", { name: "Approve completed refund" })).toHaveCount(0);
    expect((await tenant.stock()).on_hand).toBe("97");
    const rows = await activeFixture().admin.sql`select count(*)::int n from public.refunds where business_id=${tenant.businessId}::uuid`;
    expect(rows[0]!.n).toBe(0);
  });
  test("Owner inspects mixed quantities with explicit inventory preview then approves confirmed money returned", async ({ page }) => {
    await login(page, "OWNER", returnPath);
    await page.getByRole("button", { name: "Inspect RETURN-A" }).click();
    const dialog = page.getByRole("dialog", { name: "Inspect RETURN-A", exact: true });
    await dialog.getByLabel("Sellable quantity", { exact: true }).fill("2");
    await dialog.getByLabel("Unsellable quantity", { exact: true }).fill("1");
    await expect(dialog.getByText("Sellable: On Hand +2", { exact: false })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Confirm inspection" })).toBeDisabled();
    await dialog.getByRole("checkbox").check();
    await dialog.getByRole("button", { name: "Confirm inspection" }).click();
    await expect(page.getByText("2 sellable · 1 unsellable", { exact: true })).toBeVisible();
    expect((await tenant.stock()).on_hand).toBe("99");
    const approve = page.getByRole("button", { name: "Approve completed refund" });
    await expect(approve).toBeDisabled();
    await page.getByRole("checkbox", { name: /I confirm PHP 15.00 has actually been returned/u }).check();
    await approve.click();
    await expect(page.locator(".returns-refund-request")).toContainText("Approved");
    await expect(page.locator(".returns-money-grid div").filter({ has: page.getByText("Refunded", { exact: true }) })).toContainText("PHP 15.00");
    await expect(page.locator(".returns-money-grid div").filter({ has: page.getByText("Outstanding", { exact: true }) })).toContainText("PHP 0.00");
    const facts = await activeFixture().admin.sql`select count(*)::int n from public.refunds where business_id=${tenant.businessId}::uuid`;
    expect(facts[0]!.n).toBe(1);
  });
  test("mobile Returns navigation, completed list, and original Order preserve independent balances", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await login(page, "OWNER", `/returns?${scope}&state=INSPECTED`);
    await expect(page.getByRole("link", { name: "Open Return", exact: true })).toBeVisible();
    await expect(page.locator(".returns-table")).toContainText("Inspected");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.goto(`/orders/${orderId}?${scope}`);
    await expect(page.getByRole("link", { name: "Returns & refunds" })).toBeVisible();
    await expect(page.locator(".returns-financial")).toContainText("Refund status: Partially refunded");
    await expect(page.locator(".returns-money-grid div").filter({ has: page.getByText("Net paid", { exact: true }) })).toContainText("PHP 15.00");
  });
});
