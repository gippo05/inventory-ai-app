import { expect, test } from "@playwright/test";

test("local application and health endpoint are reachable", async ({ page, request }) => {
  const health = await request.get("/api/health");
  expect(health.ok()).toBe(true);
  await expect(health.json()).resolves.toMatchObject({ status: "ok" });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Products & bundles" })).toBeVisible();
  await expect(page.locator("section[role='alert']")).toContainText("valid Business and Location");
});
