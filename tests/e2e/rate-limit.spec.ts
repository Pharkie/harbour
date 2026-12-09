import { expect, test } from "@playwright/test";

import { signInThroughTheForm } from "./_auth";
import { fromFreshAddress } from "./_client-address";

// Credential-stuffing rate limit: failed logins count per IP+email, 5 in 15
// minutes, then that pair is refused however many more attempts come. The key
// includes the email, so this spec's throwaway address cannot lock the seeded
// logins every other spec uses.

test("six failed logins for one email trip the limiter; other emails unaffected", async ({ page }) => {
  await fromFreshAddress(page);
  const email = `stuffing-${Date.now()}@example.org`;
  for (let i = 0; i < 5; i++) {
    await page.goto("/sign-in");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("wrong-password");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(/sign-in\?error=1/);
  }
  // Sixth attempt: refused as rate-limited, not as a wrong password.
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/sign-in\?error=rate/);
  await expect(page.getByText(/For your security, sign-in is paused\. Try again in \d+\sminutes?, or reset your password\./)).toBeVisible();
  await expect(page.getByRole("link", { name: "reset your password" })).toHaveAttribute("href", "/forgot-password");

  // A different account from the same IP still signs in. Through the form, not
  // the shared session cookie `loginAsAdmin` hands out, because a cookie minted
  // before the limiter filled says nothing about whether a sign-in works now.
  await signInThroughTheForm(page);
});
