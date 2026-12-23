import { expect, test, type Page } from "@playwright/test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";
import postgres, { type Sql } from "postgres";

test.describe.configure({ mode: "serial" });

async function signIn(page: Page, email: string, password: string, workspace: string) {
  const loginResponse = await page.goto(`/login?next=${encodeURIComponent(workspace)}`, {
    waitUntil: "domcontentloaded",
    timeout: 20_000,
  });
  if (!loginResponse?.ok()) {
    throw new Error(`Login route failed: HTTP ${loginResponse?.status() ?? "no-response"}`);
  }
  if (await page.getByLabel("Email").count() === 0) {
    const body = (await page.locator("body").innerText()).slice(0, 300);
    throw new Error(`Login route omitted its form: ${body}`);
  }
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  const authResponsePromise = page.waitForResponse(
    (response) => response.url().includes("/auth/v1/token"),
    { timeout: 5_000 },
  ).catch(() => null);
  await page.getByRole("button", { name: "Sign in" }).click();
  const authResponse = await authResponsePromise;
  if (!authResponse) {
    const message = await page.locator(".login-form .form-message[role='alert']").textContent();
    throw new Error(`Browser sign-in stopped before the Auth request: ${message ?? "unknown"}`);
  }
  if (!authResponse.ok()) {
    const body = await authResponse.json().catch(() => ({})) as { readonly error_code?: string; readonly code?: string };
    throw new Error(`Local Supabase sign-in rejected: HTTP ${authResponse.status()} ${body.error_code ?? body.code ?? "unknown"}`);
  }
  await expect(page).toHaveURL(new RegExp(`businessId=`, "u"));
  await expect(page.getByRole("heading", { name: "Products & bundles" })).toBeVisible();
  await expect(page.locator("[aria-busy='true']")).toHaveCount(0);
}

test.describe("authoritative Catalog workspace", () => {
  const email = `catalog-e2e-${randomUUID()}@example.test`;
  const password = `Catalog-${randomUUID()}!`;
  const managerEmail = `catalog-manager-e2e-${randomUUID()}@example.test`;
  const managerPassword = `Catalog-${randomUUID()}!`;
  const cashierEmail = `catalog-cashier-e2e-${randomUUID()}@example.test`;
  const cashierPassword = `Catalog-${randomUUID()}!`;
  const businessId = randomUUID();
  const locationId = randomUUID();
  let actorId = "";
  let managerId = "";
  let cashierId = "";
  let admin: Sql;
  let supabase: SupabaseClient;

  test.beforeAll(async () => {
    const supabaseUrl = process.env.SUPABASE_URL;
    const secretKey = process.env.SUPABASE_SECRET_KEY;
    const databaseUrl = process.env.DATABASE_URL;
    if (!supabaseUrl || !secretKey || !databaseUrl) throw new Error("Catalog E2E environment is not configured");
    supabase = createClient(supabaseUrl, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const created = await supabase.auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error || !created.data.user) throw created.error ?? new Error("E2E Auth user was not created");
    actorId = created.data.user.id;
    const manager = await supabase.auth.admin.createUser({ email: managerEmail, password: managerPassword, email_confirm: true });
    if (manager.error || !manager.data.user) throw manager.error ?? new Error("E2E Manager was not created");
    managerId = manager.data.user.id;
    const cashier = await supabase.auth.admin.createUser({ email: cashierEmail, password: cashierPassword, email_confirm: true });
    if (cashier.error || !cashier.data.user) throw cashier.error ?? new Error("E2E Cashier was not created");
    cashierId = cashier.data.user.id;
    admin = postgres(databaseUrl, { max: 1, connect_timeout: 5 });
    await admin.begin(async (transaction) => {
      await transaction.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [actorId]);
      await transaction.unsafe(
        "insert into public.businesses (id, name, created_by) values ($1::uuid, 'Catalog E2E Business', $2::uuid)",
        [businessId, actorId],
      );
      await transaction.unsafe(
        "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'OWNER')",
        [businessId, actorId],
      );
      await transaction.unsafe(
        "insert into public.business_memberships (business_id, user_id, role) values ($1::uuid, $2::uuid, 'MANAGER'), ($1::uuid, $3::uuid, 'CASHIER')",
        [businessId, managerId, cashierId],
      );
      await transaction.unsafe(
        "insert into public.locations (id, business_id, name, is_active) values ($1::uuid, $2::uuid, 'Main', true)",
        [locationId, businessId],
      );
    });
  });

  test.afterAll(async () => {
    try {
      if (admin) await admin`delete from public.businesses where id = ${businessId}::uuid`;
    } finally {
      if (admin) await admin.end({ timeout: 5 });
      if (actorId) await supabase.auth.admin.deleteUser(actorId);
      if (managerId) await supabase.auth.admin.deleteUser(managerId);
      if (cashierId) await supabase.auth.admin.deleteUser(cashierId);
    }
  });

  test("signs in and creates, bundles, searches, and archives through Server Actions", async ({ page }) => {
    const workspace = `/?businessId=${businessId}&locationId=${locationId}`;
    await signIn(page, email, password, workspace);
    await expect(page.getByText("No catalog items yet")).toBeVisible();

    const emptyAddProduct = page.locator(".state-surface").getByRole("button", { name: "Add product" });
    await emptyAddProduct.click();
    await page.keyboard.press("Escape");
    await expect(emptyAddProduct).toBeFocused();
    await emptyAddProduct.click();
    const productDialog = page.getByRole("dialog", { name: "Add product" });
    await productDialog.getByLabel("SKU").fill("E2E-LAMP-1");
    await productDialog.getByLabel("Product name").fill("E2E Desk Lamp");
    await productDialog.getByLabel("Category").fill("Lighting");
    await productDialog.getByLabel("Current cost").fill("100.00");
    await productDialog.getByLabel("Retail price").fill("149.50");
    await productDialog.getByLabel("Technician price").fill("129.50");
    await productDialog.getByRole("button", { name: "Create product" }).click();
    await expect(page.getByText("E2E Desk Lamp").first()).toBeVisible();

    await page.getByRole("button", { name: "Add product" }).click();
    const repeatedProductDialog = page.getByRole("dialog", { name: "Add product" });
    await expect(repeatedProductDialog.getByLabel("SKU")).toHaveValue("");
    await repeatedProductDialog.getByLabel("SKU").fill("E2E-LAMP-2");
    await repeatedProductDialog.getByLabel("Product name").fill("E2E Task Lamp");
    await repeatedProductDialog.getByLabel("Category").fill("Lighting");
    await repeatedProductDialog.getByLabel("Retail price").fill("99.00");
    await repeatedProductDialog.getByRole("button", { name: "Create product" }).click();
    await expect(repeatedProductDialog).not.toBeVisible();
    await expect(page.getByText("E2E Task Lamp").first()).toBeVisible();

    await page.getByRole("button", { name: "Add product" }).click();
    const invalidMoneyDialog = page.getByRole("dialog", { name: "Add product" });
    await invalidMoneyDialog.getByLabel("SKU").fill("E2E-BAD-MONEY");
    await invalidMoneyDialog.getByLabel("Product name").fill("Invalid Money Product");
    await invalidMoneyDialog.getByLabel("Category").fill("Testing");
    await invalidMoneyDialog.getByLabel("Retail price").fill("1.001");
    await invalidMoneyDialog.getByRole("button", { name: "Create product" }).click();
    await expect(invalidMoneyDialog.getByRole("alert")).toContainText("valid currency precision");
    await invalidMoneyDialog.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: "Create bundle" }).click();
    const duplicateBundleDialog = page.getByRole("dialog", { name: "Create bundle" });
    await duplicateBundleDialog.getByLabel("Bundle SKU").fill("E2E-DUPLICATE-SET");
    await duplicateBundleDialog.getByLabel("Bundle name").fill("Invalid Duplicate Set");
    await duplicateBundleDialog.getByRole("button", { name: "Add row" }).click();
    await duplicateBundleDialog.getByLabel("Product 1").selectOption({ label: "E2E Desk Lamp · E2E-LAMP-1" });
    await duplicateBundleDialog.getByLabel("Product 2").selectOption({ label: "E2E Desk Lamp · E2E-LAMP-1" });
    await duplicateBundleDialog.getByRole("button", { name: "Create bundle", exact: true }).click();
    await expect(duplicateBundleDialog.getByRole("alert")).toContainText("Review the Catalog values");
    await duplicateBundleDialog.getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: "Create bundle" }).click();
    const bundleDialog = page.getByRole("dialog", { name: "Create bundle" });
    await expect(bundleDialog.getByLabel("Bundle SKU")).toHaveValue("");
    await expect(bundleDialog.getByLabel(/^Product /u)).toHaveCount(1);
    await bundleDialog.getByLabel("Bundle SKU").fill("E2E-SET-1");
    await bundleDialog.getByLabel("Bundle name").fill("E2E Desk Set");
    await bundleDialog.getByLabel("Retail price").fill("199.00");
    await bundleDialog.getByLabel("Product 1").selectOption({ label: "E2E Desk Lamp · E2E-LAMP-1" });
    await bundleDialog.getByLabel("Quantity").fill("2");
    await bundleDialog.getByRole("button", { name: "Create bundle", exact: true }).click();
    await expect(page.getByText("E2E Desk Set").first()).toBeVisible();

    await page.keyboard.press("/");
    const catalogSearch = page.getByPlaceholder("Search product, bundle, or SKU…");
    await expect(catalogSearch).toBeFocused();
    await catalogSearch.fill("E2E-LAMP-1");
    await expect(page.getByText("1 item")).toBeVisible();
    const lampDetailButton = page.getByRole("button", { name: "Open E2E Desk Lamp details" });
    await lampDetailButton.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "E2E Desk Lamp details" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(lampDetailButton).toBeFocused();
    await lampDetailButton.press("Enter");
    await page.getByRole("button", { name: "Archive product" }).click();
    const archiveDialog = page.getByRole("dialog", { name: "Archive E2E Desk Lamp?" });
    await archiveDialog.getByRole("button", { name: "Confirm archive" }).click();
    await expect(page.getByLabel("Catalog table, horizontally scrollable").getByText("Archived")).toBeVisible();

    const persisted = await admin`
      select p.status::text, p.archived_at is not null as archived,
             (select count(*)::integer from public.bundles b where b.business_id = ${businessId}::uuid) as bundle_count,
             (select count(*)::integer from public.products p2 where p2.business_id = ${businessId}::uuid and p2.sku = 'E2E-BAD-MONEY') as invalid_money_count
      from public.products p where p.business_id = ${businessId}::uuid and p.sku = 'E2E-LAMP-1'
    `;
    expect(persisted).toEqual([{ status: "INACTIVE", archived: true, bundle_count: 1, invalid_money_count: 0 }]);
  });

  test("enforces role visibility and keeps authenticated mobile Catalog lookup read-only", async ({ page }) => {
    const workspace = `/?businessId=${businessId}&locationId=${locationId}`;
    await signIn(page, managerEmail, managerPassword, workspace);
    await expect(page.getByRole("button", { name: /catalog-manager-e2e.*Manager/iu })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add product" })).toBeVisible();
    await expect(page.getByText("Team", { exact: true })).toBeVisible();
    await expect(page.getByText("Settings", { exact: true })).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, cashierEmail, cashierPassword, workspace);
    await expect(page.getByRole("button", { name: "Add product" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Create bundle" })).toHaveCount(0);
    await expect(page.locator(".table-scroll-region")).not.toBeVisible();
    await expect(page.getByRole("list", { name: "Catalog lookup results" })).toBeVisible();
    await page.getByRole("button", { name: "Open E2E Task Lamp details" }).click();
    await expect(page.getByRole("button", { name: "Archive product" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Open navigation" }).click();
    const mobileNav = page.getByRole("dialog", { name: "Application navigation" });
    await expect(mobileNav.getByText("Products", { exact: true })).toBeVisible();
    await expect(mobileNav.getByText("Marketplaces", { exact: true })).toHaveCount(0);
    await expect(mobileNav.getByText("Analytics", { exact: true })).toHaveCount(0);
    await expect(mobileNav.getByText("Team", { exact: true })).toHaveCount(0);
  });

  test("collapses and expands the desktop sidebar with keyboard-accessible controls", async ({ page }) => {
    const workspace = `/?businessId=${businessId}&locationId=${locationId}`;
    await page.setViewportSize({ width: 1280, height: 900 });
    await signIn(page, email, password, workspace);

    const shell = page.locator(".app-shell");
    const sidebar = page.locator(".desktop-sidebar");
    const contentArea = page.locator(".shell-main");
    const collapseButton = page.locator(".collapse-button");
    await expect(collapseButton).toHaveAccessibleName("Collapse navigation");
    await expect(collapseButton).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".navigation-link.is-active")).toBeVisible();

    const initialShell = await shell.elementHandle();
    expect(initialShell).not.toBeNull();
    const expandedSidebarWidth = await sidebar.evaluate((element) => element.getBoundingClientRect().width);
    const expandedContentWidth = await contentArea.evaluate((element) => element.getBoundingClientRect().width);

    await collapseButton.press("Enter");
    await expect(shell).toHaveClass(/is-collapsed/u);
    await expect(collapseButton).toHaveAccessibleName("Expand navigation");
    await expect(collapseButton).toHaveAttribute("aria-pressed", "true");
    await expect(collapseButton).toBeFocused();
    await expect(page.locator(".navigation-link.is-active")).toBeVisible();
    await expect(page.locator(".app-shell.is-collapsed .navigation-link span").first()).not.toBeVisible();

    const collapsedSidebarWidth = await sidebar.evaluate((element) => element.getBoundingClientRect().width);
    const collapsedContentWidth = await contentArea.evaluate((element) => element.getBoundingClientRect().width);
    expect(collapsedSidebarWidth).toBeLessThan(expandedSidebarWidth);
    expect(collapsedContentWidth).toBeGreaterThan(expandedContentWidth);
    expect(await shell.evaluate((element, mounted) => element === mounted, initialShell)).toBe(true);

    await collapseButton.press("Enter");
    await expect(shell).not.toHaveClass(/is-collapsed/u);
    await expect(collapseButton).toHaveAccessibleName("Collapse navigation");
    await expect(collapseButton).toHaveAttribute("aria-pressed", "false");

    await page.setViewportSize({ width: 980, height: 900 });
    await expect(sidebar).not.toBeVisible();
    await expect(page.getByRole("button", { name: "Open navigation" })).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(sidebar).toBeVisible();
  });

  test("fails closed for forged Business selection and an inactive Location", async ({ page }) => {
    const workspace = `/?businessId=${businessId}&locationId=${locationId}`;
    await signIn(page, email, password, workspace);
    await page.goto(`/?businessId=${randomUUID()}&locationId=${locationId}`);
    await expect(page.locator("section[role='alert']")).toContainText("could not be loaded");
    await admin`update public.locations set is_active = false where id = ${locationId}::uuid`;
    try {
      await page.goto(workspace);
      await expect(page.locator("section[role='alert']")).toContainText("could not be loaded");
    } finally {
      await admin`update public.locations set is_active = true where id = ${locationId}::uuid`;
    }
  });

  test("rejects a dot-segment next value that normalizes into an external network path", async ({ page }) => {
    const unsafeNext = "/%2e%2e//evil.example";
    await page.goto(`/login?next=${encodeURIComponent(unsafeNext)}`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    const authResponsePromise = page.waitForResponse((response) => response.url().includes("/auth/v1/token"));
    await page.getByRole("button", { name: "Sign in" }).click();
    expect((await authResponsePromise).ok()).toBe(true);
    await page.waitForURL((url) => url.pathname === "/");
    const result = new URL(page.url());
    expect(result.origin).toBe(new URL(process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000").origin);
    expect(result.pathname).toBe("/");
    await expect(page.locator("section[role='alert']")).toContainText("valid Business and Location");
  });
});

test("shows a safe missing-context error and usable mobile navigation", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.locator("section[role='alert']")).toContainText("valid Business and Location");
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(page.getByRole("dialog", { name: "Application navigation" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeVisible();
});
