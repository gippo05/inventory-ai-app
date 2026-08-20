import { expect, test } from "@playwright/test";

test("local bootstrap health screen is reachable", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /inventory platform is ready/i })).toBeVisible();
  await expect(page.getByRole("link", { name: /check application health/i })).toHaveAttribute("href", "/api/health");
});
