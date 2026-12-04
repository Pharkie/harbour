import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// Duplicate, first in the Status… menu (§147): the next event starts as a
// draft copy of the last one, with its tickets and none of its bookings.
//
// 🛑 THE SOURCE IS A SEEDED EVENT, READ AND NEVER WRITTEN. "None of the
// bookings" is vacuous against a source with none, and an event with bookings
// cannot be made and then removed: `deleteEvent` refuses one with any ticket
// row. `duplicateEvent` only READS the source, and the one artefact this spec
// creates is the copy, which has no bookings and deletes cleanly.
//
// 🛑 COPIES ARE SWEPT HERE AT THE START, which survives a Ctrl-C as no
// `finally` can, and admin-event-attendees.spec.ts excludes "(copy)" from the
// rows it adopts, because a copy's title contains the source's.

const SUBJECT = "Postmodern Playfulness";
/** What `duplicateEvent` appends. Named once: the sweep, the exclusion and the
 *  title assertion all have to agree with the service, not with each other. */
const COPY_SUFFIX = " (copy)";

const originOf = (page: Page) => ({ origin: new URL(page.url()).origin });

type AdminEventRow = { id: string; title: string };

const listEvents = async (page: Page): Promise<AdminEventRow[]> => {
  const res = await page.request.get("/api/events");
  expect(res.ok(), `GET /api/events: ${res.status()}`).toBe(true);
  return (await res.json()).events as AdminEventRow[];
};

/** Delete a copy this spec made, and prove it went. Unpublish first — the API
 *  refuses to delete a live event on purpose — and send the Origin explicitly,
 *  because Astro's CSRF check 403s an origin-less write before the handler is
 *  reached and the litter then lands in a different spec. */
async function removeCopy(page: Page, id: string): Promise<void> {
  await page.request.patch(`/api/events/${id}`, { data: { published: false }, headers: originOf(page) });
  const del = await page.request.delete(`/api/events/${id}`, { headers: originOf(page) });
  expect(del.status(), `cleanup: DELETE /api/events/${id}`).toBe(200);
}

/**
 * Sweep any copy a killed run left behind, then answer with the SEEDED event's
 * id. Arranged at the start of each test, not in a fixture.
 *
 * Scoped to copies OF THIS SUBJECT — a blanket "ends in (copy)" sweep would
 * reach into whatever another spec happened to be holding.
 */
async function subject(page: Page): Promise<AdminEventRow> {
  const events = await listEvents(page);
  for (const stale of events.filter((e) => e.title.startsWith(SUBJECT) && e.title.endsWith(COPY_SUFFIX))) {
    await removeCopy(page, stale.id);
  }
  // 🛑 `!endsWith(COPY_SUFFIX)`, so a copy that somehow outlived the sweep can
  // never be adopted as this spec's own source — which would duplicate a
  // duplicate and assert against a draft with no bookings.
  const seeded = events.find((e) => e.title.startsWith(SUBJECT) && !e.title.endsWith(COPY_SUFFIX));
  expect(seeded, `the seed must carry an event titled "${SUBJECT}…" WITH bookings`).toBeTruthy();
  // The TITLE comes back too, so the copy's heading can be asserted as a whole
  // string built from the source's own.
  return seeded!;
}

/** The number of attendee rows on an event, read off the endpoint the list is
 *  drawn from. */
async function attendeeRowCount(page: Page, eventId: string): Promise<number> {
  const res = await page.request.get(`/api/events/${eventId}/attendees`);
  expect(res.ok(), `GET /api/events/${eventId}/attendees: ${res.status()}`).toBe(true);
  return ((await res.json()) as { rows: unknown[] }).rows.length;
}

test("Duplicate makes a DRAFT copy with the tickets and none of the bookings", async ({ page }) => {
  await loginAsAdmin(page);
  const { id: sourceId, title: sourceTitle } = await subject(page);
  // The premise of "none of the bookings", stated rather than assumed: on a
  // source with no bookings the copy's "SHOWING 0 OF 0" is true of everything
  // and proves nothing.
  const booked = await attendeeRowCount(page, sourceId);
  expect(booked, `"${SUBJECT}" must have bookings for this test to mean anything`).toBeGreaterThan(0);
  let copyId: string | null = null;

  try {
    await page.goto(`/admin/events/${sourceId}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 20000 });

    // First in the menu, in both states, because it changes nothing on the
    // event you are looking at.
    await page.getByRole("button", { name: "Status…" }).click();
    const items = page.getByRole("menuitem");
    await expect(items.first()).toHaveText(/Duplicate this event/i);

    await page.getByRole("menuitem", { name: /Duplicate this event/i }).click();
    // §140: the menu never confirms anything — every item opens a dialog, and
    // this one says what the copy will and will not carry.
    await expect(page.getByRole("dialog")).toContainText(/change them before you publish/i);
    await page.getByRole("button", { name: "Create the copy" }).click();

    // It lands ON the copy, which is the only confirmation it needs.
    await expect(page).toHaveURL(new RegExp(`/admin/events/(?!${sourceId})[0-9a-f-]{36}$`), { timeout: 20000 });
    copyId = page.url().split("/").pop()!;

    // Marked in the title, so the events list cannot show two identical rows.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`${sourceTitle}${COPY_SUFFIX}`);
    // 🛑 BORN A DRAFT, whatever the original was. The CHIP specifically — "Draft"
    // is also the Public page row in the rail.
    await expect(page.locator(".tag").getByText("Draft", { exact: true })).toBeVisible();

    // The tickets came across and the bookings did not.
    await page.getByRole("tab", { name: "Ticket types" }).click();
    await expect(page.getByText(/Standard|Member/).first()).toBeVisible();
    await page.getByRole("tab", { name: "Attendees" }).click();
    await expect(page.getByText(/SHOWING 0 OF 0/)).toBeVisible();

    // 🛑 AND THE SOURCE STILL HAS ITS OWN. Without this, a Duplicate that MOVED
    // the bookings rather than leaving them would satisfy every line above.
    expect(await attendeeRowCount(page, sourceId), "duplicating must not move the source's bookings").toBe(booked);
  } finally {
    // 🛑 CLEAN UP IN A FINALLY as well as sweeping at the start: this suite runs
    // against the shared dev database, and the sweep only helps the NEXT run.
    if (copyId) await removeCopy(page, copyId);
  }
});
