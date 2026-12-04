import { expect, test } from "@playwright/test";

import { loginAsAdmin } from "../_auth";
import { ORG_NAME } from "../../../src/lib/org";

// THE EVENT BOOKING PANEL, with payments configured.
//
// This spec exists in its own project because the panel only renders when
// isStripeConfigured() is true, and the main suite deliberately runs with Stripe
// DORMANT so events.spec can assert the honest 503. See playwright.config.ts.
//
// Nothing here completes a checkout. The key is fake; the panel is client-side.

const REF = "AB12345";

async function setReference(page: import("@playwright/test").Page, value: string) {
  const r = await page.request.patch("/api/settings", { data: { giftAid: { hmrcReference: value } } });
  expect(r.ok(), "settings PATCH").toBeTruthy();
}

test("the booking panel offers a small ask, itemises the total, and only then offers Gift Aid", async ({ page }) => {
  await loginAsAdmin(page);
  await setReference(page, REF);
  try {
    await page.goto("/events/annual-conference-2026");
    const cells = page.getByRole("group", { name: /donation/i }).getByRole("button");

    // The SMALL ask: someone is being invited on the way past a ticket they are
    // already paying for. The Donate page asks for more (see donate.spec).
    await expect(cells).toHaveText(["None", "£2", "£5", "£20", "Other"]);
    await expect(cells.first()).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText(/Add Gift Aid/)).toHaveCount(0);

    // The panel is a React island: on a slow runner the SSR buttons are
    // clickable before hydration, and a pre-hydration click lands on dead
    // HTML (CI failed exactly so — £5 focused, "None" still pressed). Retry
    // the click until the island answers.
    await expect(async () => {
      await cells.nth(2).click(); // £5
      await expect(cells.nth(2)).toHaveAttribute("aria-pressed", "true", { timeout: 1000 });
    }).toPass();
    await expect(page.getByText("Add Gift Aid to your £5.00 donation and it becomes £6.25")).toBeVisible();
    await expect(page.getByText(/can't be claimed on the ticket/)).toBeVisible();
    await expect(page.getByRole("checkbox", { name: /Add Gift Aid/ })).not.toBeChecked();
    // The declaration is read BEFORE the tick, not revealed by it: consent
    // wording the donor must see before agreeing (docs/copy-style.md).
    await expect(page.getByText(new RegExp(`^I want to Gift Aid my donation of £5\\.00 to the ${ORG_NAME}\\. I am a UK taxpayer`))).toBeVisible();

    // THE TOTAL ITEMISES. A single figure hides which part is the gift, and the
    // two are not the same kind of thing — one buys a place, the other is
    // claimable, and they are stored as separate lines for that reason.
    const panel = await page.evaluate(() => document.body.innerText);
    expect(panel).toContain("Donation");
    expect(panel).toMatch(/£5\.00|£5\b/);
    expect(panel).toContain("Total");

    // Back to None and the whole Gift Aid block goes.
    await cells.first().click();
    await expect(page.getByText(/Add Gift Aid/)).toHaveCount(0);
  } finally {
    await setReference(page, "");
  }
});

// NO COUNT OF PLACES UNTIL TEN OR FEWER ARE LEFT: a count would tell everyone
// how an event was selling. The seeded conference has 150 places and plenty of
// them, so the panel names no number at all, and the lines it shows instead are
// unit tested in
// tests/unit/event-nudges.test.ts. A sold-out event still says so BEFORE the
// form (home.spec.ts).
test("the panel says no count of places while there are plenty", async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto("/events/annual-conference-2026");
  const panel = page.locator("#event-booking-panel");
  await expect(panel.getByRole("group", { name: "Ticket type" })).toBeVisible();
  await expect(panel.getByText(/\d+ of \d+ left|places? left/i)).toHaveCount(0);
});
