import { expect, test, type Page } from "@playwright/test";

import { loginAsOverdueMember, loginAsSubscribedMember } from "./_auth.js";

// The money controls on /account's membership card. What the card derives from
// the summary (awaiting a card, ended, an unfinished join, a renewal waiting on
// the bank) is pinned in account-summary.integration; `isOverdueRenewal` in
// card-setup-live.integration; pausing and resuming in
// membership-self-service.integration. The card ask for a member inside their
// year is pressed in payments/account-card.spec.ts.

// A member with no card whose renewal date has gone has no date to anchor a
// subscription to, so the card asks for this year's fee through the join
// Checkout ("Renew now"), never "Add a payment card", which would either charge
// them under a button that promised not to or save a card nothing collects on.
test("past the renewal date, the card offers Renew now for the member's own tier", async ({ page }) => {
  await loginAsOverdueMember(page);

  const renew = page.getByRole("button", { name: "Renew now" });
  await expect(renew).toBeVisible();
  await expect(page.getByRole("button", { name: "Add a payment card" })).toHaveCount(0);

  const form = page.locator('form[action="/api/membership/join"]').filter({ has: renew });
  await expect(form.locator('input[name="tierSlug"]')).toHaveValue("intl-member");

  const card = page.locator("section").filter({ hasText: "Membership" }).first();
  await expect(card.getByText("Ran out", { exact: true })).toBeVisible();
  await expect(card.getByText("Ready to renew", { exact: true })).toBeVisible();
});

/** Auto-renewal ON, the seeded state, through the member's own route. Run at
 *  the start and in a `finally`, so a run that dies between the two presses
 *  leaves nothing for the next one to find. */
async function autoRenewalOn(page: Page): Promise<void> {
  const origin = new URL(page.url()).origin;
  const res = await page.request.post("/api/account/membership", { form: { action: "resume-renewal" }, headers: { origin }, maxRedirects: 0 });
  expect(res.status(), "resume-renewal answers with a redirect").toBe(303);
  expect(res.headers().location, "auto-renewal is on").toContain("membership=resumed");
}

// Turning auto-renewal off schedules the end of the membership; turning it back
// on clears it. With no live Stripe call against the seeded subscription id it
// records the choice locally, which is what is asserted.
test("a member with a subscription turns auto-renewal off and back on", async ({ page }) => {
  await loginAsSubscribedMember(page);
  await autoRenewalOn(page);
  try {
    await page.goto("/account");
    await expect(page.getByText("Renews", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Turn off auto-renewal" }).click();
    await expect(page).toHaveURL(/membership=paused/);
    await expect(page.getByText(/Auto-renewal is off/).first()).toBeVisible();
    await expect(page.getByText("Ends", { exact: true })).toBeVisible();
    await expect(page.getByText("Renews", { exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "Turn on auto-renewal" }).click();
    await expect(page).toHaveURL(/membership=resumed/);
    await expect(page.getByRole("button", { name: "Turn off auto-renewal" })).toBeVisible();
    await expect(page.getByText("Renews", { exact: true })).toBeVisible();
  } finally {
    await autoRenewalOn(page);
  }
});
