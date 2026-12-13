import { expect, test } from "@playwright/test";

// The confirmation reads the same whatever address was typed, so it carries the
// way in for somebody who is already set up.
test("the welcome confirmation points to the forgotten-password page", async ({ page }) => {
  await page.goto("/welcome?sent=1");
  await expect(page.getByRole("link", { name: "Forgotten your password?" })).toHaveAttribute("href", "/forgot-password");
});
