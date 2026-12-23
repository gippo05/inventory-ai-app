import { expect, test } from "@playwright/test";

test("local application and health endpoint are reachable", async ({ page, request }) => {
  const health = await request.get("/api/health");
  expect(health.ok()).toBe(true);
  await expect(health.json()).resolves.toMatchObject({ status: "ok" });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Products & bundles" })).toBeVisible();
  await expect(page.locator("section[role='alert']")).toContainText("valid Business and Location");
});

test("login fields cannot accept input before client hydration", async ({ page }) => {
  let releaseScripts!: () => void;
  const scriptsReady = new Promise<void>((resolve) => { releaseScripts = resolve; });
  await page.route(/\/_next\/static\/.*\.js(?:\?|$)/u, async (route) => {
    await scriptsReady;
    await route.continue();
  });

  try {
    await page.goto("/login", { waitUntil: "commit" });
    await expect(page.getByLabel("Email")).toBeVisible();
    await expect(page.getByLabel("Email")).toBeDisabled();
    await expect(page.getByLabel("Password")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeDisabled();
  } finally {
    releaseScripts();
  }

  await expect(page.getByLabel("Email")).toBeEditable();
  await expect(page.getByLabel("Password")).toBeEditable();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled();
});
