import { expect, test } from "@playwright/test";

import { SEEDED_ADMIN_EMAIL } from "./_auth.js";
import { fromFreshAddress } from "./_client-address.js";

// Booking must work with JavaScript off.
//
// One form, which the island intercepts when it has hydrated and which posts
// for real when it hasn't. /api/events/[id]/book answers a form-encoded POST
// with a 303 back to the event page carrying ?booked=1 or ?book=<reason>, and
// the panel renders the same confirmation and the same errors either way.
//
// No CSS in the mechanism: a <noscript><style> override would be dropped by the
// production CSP (style-src has no 'unsafe-inline'), and a form post has
// nothing to block.
test.use({ javaScriptEnabled: false });

test("a member books a free place with JavaScript off, and their access need reaches the attendee list", async ({ page }) => {
  // Sign-in is a plain form POST, so it works here too.
  await page.goto("/sign-in");
  await page.locator('input[name="email"]').fill(SEEDED_ADMIN_EMAIL);
  await page.locator('input[name="password"]').fill("harbour-admin");
  await page.locator('button[type="submit"]').first().click();
  await page.waitForLoadState("load");

  await page.goto("/events/reading-group-heidegger");
  const form = page.locator("form#event-booking");
  await expect(form).toHaveAttribute("action", /\/api\/events\/[0-9a-f-]+\/book$/);
  await expect(form).toHaveAttribute("method", /post/i);
  await expect(page.locator('input[name="ticketLabel"][value="Member"]')).toHaveCount(1);

  // The access need is server-rendered and carried by the real form
  // (`form="event-booking"`), so a no-JS booking includes it.
  const need = `Step-free access, please. ${Date.now()}`;
  await page.locator('textarea[name="accessNeeds"]').fill(need);

  // The booking form's own submit. "Not you?" sits inside this form in the DOM
  // but posts the sign-out form via `form="not-you"`; a submit with no `form`
  // attribute is the one that belongs to the form it is written in.
  const btn = page.locator('form#event-booking button[type="submit"]:not([form])');
  await expect(btn).toHaveText(/Register · free/);
  await btn.click();
  await page.waitForURL(/booked=1/);

  const panel = page.locator("[data-event-id]");
  await expect(panel).toContainText(/You’re booked onto this event/);

  // Read the place back, then free it: these specs run against the shared dev
  // database, and a live ticket changes what the next run sees. Cancelling is
  // the only route the product has; a cancelled row holds no seat.
  const eventId = await panel.getAttribute("data-event-id");
  const origin = new URL(page.url()).origin;
  const list = await page.request.get(`/api/events/${eventId}/attendees`);
  expect(list.ok(), "the admin attendee list should be readable to clean up").toBeTruthy();
  const { rows: bookings } = (await list.json()) as { rows: { id: string; email: string | null; accessNeeds: string | null; cancelledAt: string | null }[] };
  const mine = bookings.filter((b) => b.email === SEEDED_ADMIN_EMAIL && !b.cancelledAt);
  expect(mine.length, "the booking this test just made should be in the list").toBeGreaterThan(0);
  expect(mine.map((b) => b.accessNeeds), "the need typed with JavaScript off should be on the seat").toContain(need);
  for (const b of mine) {
    const res = await page.request.post(`/api/bookings/${b.id}/cancel`, {
      data: { reason: "e2e cleanup" },
      headers: { origin },
    });
    expect(res.ok(), `cancelling ${b.id} should succeed`).toBeTruthy();
  }
  const after = (await (await page.request.get(`/api/events/${eventId}/attendees`)).json()) as { rows: { email: string | null; cancelledAt: string | null }[] };
  expect(after.rows.filter((b) => b.email === SEEDED_ADMIN_EMAIL && !b.cancelledAt)).toHaveLength(0);
});

test("a refusal comes back as a sentence, not a reason code", async ({ page }) => {
  // Signed out, so this post counts against a per-address booking limit: a key
  // of its own (tests/e2e/_client-address.ts).
  const from = await fromFreshAddress(page);
  await page.goto("/events/reading-group-heidegger");
  const eventId = await page.locator("[data-event-id]").getAttribute("data-event-id");

  // Signed out, posting the members' tier: refused on audience. The point is what
  // the page then SAYS: rendering the code raw ("members_only") is the failure.
  const res = await page.request.post(`/api/events/${eventId}/book`, {
    form: { slug: "reading-group-heidegger", ticketLabel: "Member", attendeeEmail: "nojs-anon@example.invalid" },
    headers: { origin: new URL(page.url()).origin, "x-forwarded-for": from },
    maxRedirects: 0,
  });
  expect(res.status()).toBe(303);
  expect(res.headers()["location"]).toContain("book=members_only");

  await page.goto(res.headers()["location"]!);
  const panel = page.locator("[data-event-id]");
  await expect(panel).toContainText(/This event is for members/);
  await expect(panel).not.toContainText("members_only");
});
