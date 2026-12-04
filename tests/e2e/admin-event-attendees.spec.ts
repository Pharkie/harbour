import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// The attendee list on the day (§84, §94): the access need is READABLE IN FULL
// in the row, not a flag, a summary or truncated, and a seat ticked as
// attended stays ticked. The counts, the chips and the CPD certificates behind
// the past state are pinned in tests/integration/event-attendees and
// event-attendance.

test.beforeEach(async ({ page }) => loginAsAdmin(page));

// The seeded upcoming event that HAS bookings, named rather than taken off the
// top of the list: the events list sorts by date, so "the first row" is
// whichever event happens to be nearest.
const UPCOMING = "Postmodern Playfulness";

/** Open its attendee list. Goes through the events list because the seed's ids
 *  are random. */
const openAttendees = async (page: Page) => {
  await page.goto("/admin/events");
  // `visible=true` because the events list draws its rows TWICE (§91): a phone
  // card and a table row, one hidden by breakpoint rather than unmounted. Source
  // order puts the card first, so a bare `.first()` picks the hidden one.
  // 🛑 `hasNotText: "(copy)"`. `admin-event-duplicate.spec.ts` duplicates this
  // event, and Duplicate appends " (copy)" to the title, so a copy left by a
  // killed run CONTAINS this spec's search string. It is a draft with no
  // bookings, so adopting it would turn every assertion below red on a fault
  // belonging to another file.
  const row = page
    .locator('a[href^="/admin/events/"]')
    .filter({ hasText: UPCOMING })
    .filter({ hasNotText: "(copy)" })
    .locator("visible=true");
  await expect(row.first()).toBeVisible({ timeout: 20000 });
  const href = await row.first().getAttribute("href");
  // The /attendees path redirects to the record's Attendees tab; the events
  // list and bookmarks point at it.
  await page.goto(`${href}/attendees`);
  await expect(page).toHaveURL(/\?tab=attendees$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole("tab", { name: "Attendees" })).toHaveAttribute("aria-selected", "true");
};

test("the need itself is IN the row, never a bare flag", async ({ page }) => {
  await openAttendees(page);
  // Reading the seeded need off the row proves the column carries text. A flag
  // saying "has access needs" would send staff back to the record.
  // `.filter(visible)` — the phone cards are in the DOM too, hidden by
  // breakpoint, and `.first()` is whichever came first in source order.
  await expect(page.getByText("I use a screen reader. Slides sent beforehand would help.").locator("visible=true").first()).toBeVisible();
  await expect(page.getByText(/has access needs$/)).toHaveCount(0);
});

test("ticking a seat as attended sticks across a reload", async ({ page }) => {
  await openAttendees(page);
  const first = page.locator('input[type="checkbox"][aria-label$="attended"]:visible').first();
  const who = await first.getAttribute("aria-label");
  // FLIP, don't assume. The dev database is shared with whatever ran before —
  // an earlier run of this spec leaves a seat ticked, and asserting "starts
  // unticked" then reports a product bug for its own residue. Toggling is also
  // the honest test: the write has to persist in both directions.
  const was = await first.isChecked();
  const post = () => page.waitForResponse((r) => r.url().includes("/attendees") && r.request().method() === "POST");
  await Promise.all([post(), was ? first.uncheck() : first.check()]);
  await page.reload();
  const after = page.locator(`input[aria-label="${who}"]:visible`);
  await expect(after).toBeVisible({ timeout: 20000 });
  await (was ? expect(after).not.toBeChecked() : expect(after).toBeChecked());
  // Put it back, so the next spec (and the next run) starts where this one did.
  await Promise.all([post(), was ? after.check() : after.uncheck()]);
});
