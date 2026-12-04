import { expect, test } from "@playwright/test";

import { loginAsMember } from "./_auth.js";
import { createFixtureEvent, deleteFixtureEvent, withAdminApi } from "./_event-fixture.js";
import { mailbox } from "../../src/lib/org";

// "Email me if a place comes up" on a full event: the panel offers it in place
// of the booking form, a signed-in reader asks in one press, the page
// remembers, and staff see them on it. The rules behind it are pinned in
// tests/integration/event-waiting-list.integration.test.ts.
//
// 🛑 A FIXTURE EVENT WITH NO PLACES AT ALL, NOT A FULL ONE. A total of 0 is
// full with nobody booked, and an event with a seat on it cannot be deleted
// (`deleteEvent` refuses a ticket row), so this is the one shape that goes all
// the way back out. The list rows go with it (ON DELETE CASCADE). A year out,
// so a leftover from an interrupted run is never "the next event" another
// spec reads off the homepage.

const YEAR_MINUTES = 400 * 24 * 60;

test("a member joins a full event's waiting list in one press, and staff see them on it", async ({ page, baseURL }) => {
  const ev = await withAdminApi(baseURL!, (api, origin) =>
    createFixtureEvent(api, origin, {
      title: `ZZ Spec waiting list ${Date.now()}`,
      published: true,
      capacity: 0,
      startsInMinutes: YEAR_MINUTES,
      tiers: [{ label: "Standard", pricePennies: 0 }],
    }),
  );
  try {
    await loginAsMember(page);
    await page.goto(`/events/${ev.slug}`);
    await expect(page.getByText("No places available.")).toBeVisible();
    // No booking form under it: nothing to fill in but the one button.
    await expect(page.getByLabel("Email", { exact: true })).toHaveCount(0);

    // Works hydrated or not: before the island answers, the button posts the
    // real form and the page comes back saying the same thing.
    await page.getByRole("button", { name: "Email me if a place comes up" }).click();
    // A status, so it is announced; hydrated, it also takes the focus.
    await expect(page.getByRole("status").filter({ hasText: "Done. If a place comes up, we’ll email you. It won’t be held for you: whoever books first gets it." })).toBeVisible();

    // Nothing a member reads calls it a waiting list.
    await expect(page.locator("#event-booking-panel")).not.toContainText(/waiting list/i);

    // The PAGE knows, not only the island that was pressed.
    await page.goto(`/events/${ev.slug}`);
    await expect(page.getByText("Done. If a place comes up, we’ll email you. It won’t be held for you: whoever books first gets it.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Email me if a place comes up" })).toHaveCount(0);

    const entries = await withAdminApi(baseURL!, async (api) => {
      const res = await api.get(`/api/events/${ev.id}/waiting-list`);
      expect(res.ok(), `read the waiting list: ${res.status()}`).toBeTruthy();
      return ((await res.json()) as { entries: { email: string; emailedAt: string | null }[] }).entries;
    });
    expect(entries).toEqual([expect.objectContaining({ email: mailbox("student"), emailedAt: null })]);
  } finally {
    await withAdminApi(baseURL!, (api, origin) => deleteFixtureEvent(api, origin, ev.id));
  }
});
