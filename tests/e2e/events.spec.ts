import { type APIResponse, expect, request as playwrightRequest, test } from "@playwright/test";

import { loginAsMember, signInAsAdminApi } from "./_auth";
import { createFixtureEvent, deleteFixtureEvent, withAdminApi } from "./_event-fixture";

test("events listing links through to a detail page", async ({ page }) => {
  await page.goto("/events");
  await expect(page.getByRole("heading", { name: "Events", exact: true })).toBeVisible();

  await page.locator('a[href^="/events/"]').first().click();
  await expect(page).toHaveURL(/\/events\/[a-z0-9-]+$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

/**
 * A member books from the event page on a phone, through the booking sheet.
 *
 * A concession is about means, not membership: a member may book it, though
 * they still may not take the standard rate while a members' rate exists, and
 * the price they are quoted stays their own. The concession is the free row, so
 * the booking completes without Stripe, and £0 beside a £12 members' rate makes
 * the quoting rule loud: get it wrong and the bar reads "From free".
 *
 * The bar exists only once the island has hydrated, so booking through the
 * sheet proves the JavaScript path; event-booking-no-js.spec.ts holds the other.
 *
 * The event is reused by title and unpublished at the end: `deleteEvent` refuses
 * an event carrying a ticket row, and a cancelled booking is still a row.
 */
test("a member books the free concession from the event page on a phone, and the standard rate stays closed to them", async ({ page, request, baseURL }) => {
  const TITLE = "ZZ Spec concession event";
  const origin = baseURL!;
  const headers = { origin };
  await signInAsAdminApi(request, origin);

  const json = async <T>(r: APIResponse, what: string): Promise<T> => {
    expect(r.ok(), `${what} — ${r.status()} ${await r.text()}`).toBe(true);
    return (await r.json()) as T;
  };

  const listed = await json<{ events: { id: string; title: string }[] }>(await request.get("/api/events"), "the admin events list");
  const id =
    listed.events.find((e) => e.title === TITLE)?.id ??
    (await json<{ id: string }>(await request.post("/api/events", { data: { title: TITLE }, headers }), `created ${TITLE}`)).id;

  const at = new Date(Date.now() + 120 * 60_000);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const p = (t: string) => parts.find((x) => x.type === t)!.value;

  const saved = await json<{ event: { slug: string } }>(
    await request.patch(`/api/events/${id}`, {
      data: {
        startsAtLocal: `${p("year")}-${p("month")}-${p("day")}T${p("hour")}:${p("minute")}`,
        location: "Online",
        format: "online",
        capacity: 20,
        tiers: [
          { label: "Member", pricePennies: 1200, audience: "members", eligibility: null, concession: false },
          { label: "Standard", pricePennies: 1800, audience: "public", eligibility: null, concession: false },
          { label: "Student / unwaged", pricePennies: 0, audience: "public", eligibility: null, concession: true },
        ],
        published: true,
      },
      headers,
    }),
    `published ${TITLE}`,
  );
  const slug = saved.event.slug;

  // `ticketType` is the row's name coming back (services/event-attendees.ts
  // listAttendees); `ticketLabel` is its name going in.
  const liveBookings = async () => {
    const { rows: bookings } = await json<{ rows: { id: string; ticketType: string; cancelledAt: string | null }[] }>(
      await request.get(`/api/events/${id}/attendees`),
      "the bookings on the spec event",
    );
    return bookings.filter((b) => !b.cancelledAt);
  };
  const freeTheSeats = async () => {
    for (const b of await liveBookings()) {
      const cancelled = await request.post(`/api/bookings/${b.id}/cancel`, { data: { reason: "e2e cleanup" }, headers });
      expect(cancelled.ok(), `cancelling ${b.id} — a cleanup that silently does nothing is worse than none`).toBe(true);
    }
    expect(await liveBookings(), "the spec event should hold no live place").toHaveLength(0);
  };
  await freeTheSeats();

  try {
    // The seeded STUDENT member: a current membership, so the members' rate is theirs.
    await loginAsMember(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/events/${slug}`);

    // The pinned bar quotes the member's own rate, not the free concession.
    const bar = page.locator('button[aria-controls="event-booking-panel"]');
    const strip = bar.locator("xpath=ancestor::div[contains(@class,'fixed')][1]");
    await expect(bar, "the bar only exists once the island has hydrated").toBeVisible();
    await expect(strip, "the member should be quoted their own rate").toContainText("£12");
    await expect(strip, "the free concession was quoted as the member's price").not.toContainText(/free/i);

    await bar.click();
    const sheet = page.locator("#event-booking-panel");
    await expect(sheet).toBeVisible();

    // 🛑 THE OPEN SHEET IS MODAL, AND TAB KEEPS TO IT. Off the end of the sheet
    // is the page under the backdrop; Tab wraps to ✕, and Shift+Tab back.
    // The sheet opens on the member's £12 rate, so the button reads "Book · £12"
    // here and "Register · free" once the concession is chosen below.
    const close = sheet.getByRole("button", { name: "Close booking" });
    const submit = sheet.getByRole("button", { name: /^(Book|Register)\b/ });
    await expect(close, "focus lands on ✕ as the sheet opens").toBeFocused();
    await expect(submit, "the sheet opens on the member's own rate").toHaveText("Book · £12");
    await submit.focus();
    await page.keyboard.press("Tab");
    await expect(close, "Tab off the last control should wrap to ✕, not reach the page behind").toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(submit, "Shift+Tab off ✕ should wrap to the last control").toBeFocused();

    const radio = (label: string) => `input[name="ticketLabel"][value="${label}"]`;
    const row = (label: string) => sheet.locator(radio(label));
    await expect(row("Student / unwaged"), "the concession was greyed out for a member").toBeEnabled();
    await expect(row("Standard"), "a member with a rate of their own may not take the standard one").toBeDisabled();
    // Their own rate is the default: the concession is chosen, never arrived at.
    await expect(row("Member"), "the member should land on their own rate").toBeChecked();

    // `has` is queried inside the label, so its locator is the page's, not the sheet's.
    await sheet.locator("label", { has: page.locator(radio("Student / unwaged")) }).click();
    await expect(row("Student / unwaged")).toBeChecked();
    // A declared rate: the booker confirms they are eligible.
    await sheet.locator("input[name=eligibilityDeclared]").check();
    await sheet.getByRole("button", { name: "Register · free" }).click();
    await expect(sheet).toContainText("You’re booked onto this event. See you there.");
    // A member can sign in, so the booking is pointed at their account, by
    // the account's name rather than a heading it may not be showing.
    await expect(sheet).toContainText("It’s in your account.");
    // The button that had the focus is gone; the confirmation takes it, so a
    // screen reader reads it rather than falling to the top of the page.
    await expect(sheet.getByRole("status"), "the confirmation should take the focus from the button it replaced").toBeFocused();
    expect((await liveBookings()).map((b) => b.ticketType), "the place should be recorded against the concession").toEqual(["Student / unwaged"]);

    // The endpoint holds the same rule. 400 `bad_ticket` is "that row is not one
    // of yours"; 403 is the members-only refusal a visitor gets.
    const refused = await page.request.post(`/api/events/${id}/book`, { data: { ticketLabel: "Standard" }, headers });
    expect(refused.status(), "the standard rate should still be closed to a member").toBe(400);
    expect(((await refused.json()) as { reason?: string }).reason).toBe("bad_ticket");
  } finally {
    await freeTheSeats();
    await json<{ event: { published: boolean } }>(await request.patch(`/api/events/${id}`, { data: { published: false }, headers }), "unpublished the spec event");
    expect((await request.get(`/events/${slug}`)).status(), "the spec event should be off the public site").toBe(404);
  }
});

// Who may come is said on the row: a members' event's /events row says so to a
// visitor before they open it, and says nothing to a member, whose event it is.
//
// Four months out: a published fixture near now would be the homepage's "next
// event" for every spec running beside this one.
test("a members' event says Members only on its /events row to a visitor, and not to a member", async ({ page, baseURL }) => {
  await withAdminApi(baseURL!, async (api, origin) => {
    const ev = await createFixtureEvent(api, origin, {
      title: "ZZ Spec members-only listing",
      startsInMinutes: 120 * 24 * 60,
      published: true,
      tiers: [{ label: "Member", pricePennies: 0, audience: "members" }],
    });
    try {
      const row = page.locator(`a[href="/events/${ev.slug}"]`);
      await page.goto("/events");
      await expect(row).toContainText(ev.title);
      await expect(row, "a visitor should be told before opening it").toContainText("Members only");

      await loginAsMember(page);
      await page.goto("/events");
      await expect(row).toContainText(ev.title);
      await expect(row, "a current member should not be told an event of theirs is closed").not.toContainText("Members only");
    } finally {
      await deleteFixtureEvent(api, origin, ev.id);
    }
  });
});

// Google's and Outlook's servers fetch the feed themselves, with no cookies and
// no basic-auth header, so a gate on /events.ics (a session requirement, a
// members-only guard) would break every subscription while the site looked fine.
// Caddy exempts the path from basic auth (deploy/harbour.caddy).
test("the calendar feed answers a cold, anonymous request with events in it", async ({ baseURL }) => {
  const anon = await playwrightRequest.newContext({ baseURL });
  try {
    const res = await anon.get("/events.ics");
    expect(res.status(), "GET /events.ics with no cookies").toBe(200);
    expect(res.headers()["content-type"], "a calendar, not a web page").toContain("text/calendar");
    const body = await res.text();
    expect(body).toContain("BEGIN:VCALENDAR");
    // A feed that parses but is empty gives a subscriber a calendar that never
    // shows anything.
    expect(body, "the feed carries at least one VEVENT").toContain("BEGIN:VEVENT");
  } finally {
    await anon.dispose();
  }
});
