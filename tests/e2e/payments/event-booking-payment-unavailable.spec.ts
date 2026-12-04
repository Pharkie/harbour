import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import { signInAsAdminApi } from "../_auth";
import { fromFreshAddress } from "../_client-address";
import { STRIPE_STUB_CONTROL_PATH, stripeStubUrl } from "../_stripe-stub-url";
import { mailbox } from "../../../src/lib/org";

// WHAT SOMEBODY BOOKING A PAID PLACE SEES WHEN STRIPE WILL NOT OPEN A CHECKOUT
// SESSION — end to end, through the real panel, against a Stripe that really
// does refuse.
//
// 🛑 THE OUTAGE IS THE STUB, AND THAT IS WHY THIS SPEC CAN EXIST AT ALL.
// `tests/e2e/_stripe-stub.ts` answers every path with 400 in Stripe's own error
// envelope, and `playwright.config.ts` points this project's server at it with
// `STRIPE_API_BASE`. So the payments server has live-looking keys, the seed has
// a priced public ticket, and a Stripe that always says no: the production
// failure this spec holds the booking route to.
//
// 🛑 IT IS THE INTEGRATION TEST'S OTHER HALF, NOT A DUPLICATE OF IT.
// `tests/integration/event-booking-payment-unavailable.integration.test.ts`
// calls the route with a faked SDK and asserts what the database does. This one
// presses the real button and asserts the three things only the whole stack can
// answer: what the panel SAYS, whether the form somebody has just filled in is
// still there to press again, and whether the office would find them on the
// attendee list. A refusal the service handles perfectly and the panel renders
// as a confirmation is still a broken booking.
//
// 🛑 AND IT IS THE ASSERTION THE SIBLING PROJECT COULD NOT MAKE.
// `tests/e2e/events.spec.ts` runs with Stripe DORMANT, so its paid booking is
// refused `payments_not_live` long before anybody reaches a Checkout Session.
// The branch below only exists on a server with a key.

/** The seeded reading group: unlimited capacity, no donation invited, and a
 *  public "Standard" ticket at £8 beside a members-only free one. Chosen for the
 *  capacity — `annual-conference-2026` has 150 places and a "N of 150 left" line
 *  two sibling specs read, so a seat leaked from here would show up in them. */
const EVENT_SLUG = "reading-group-heidegger";
const EVENT_PATH = `/events/${EVENT_SLUG}`;

/** Unique per run. The gate re-seeds the e2e database, but a bare
 *  `bunx playwright test` runs against the session's own dev database, where a
 *  fixed address would make the second run read the first run's evidence. */
const attendee = () => mailbox(`booking-refused-${Date.now()}`);

/** The sentence, from the one place it is written (src/lib/payment-refusal.ts).
 *  Typed out rather than imported: a spec that imports the string it is checking
 *  passes whatever the string says. */
const SENTENCE = "Payment could not be started. Nothing has been taken; please try again in a few minutes.";

const control = `${stripeStubUrl()}${STRIPE_STUB_CONTROL_PATH}`;

/** Wait for the booking island to HYDRATE before pressing anything in it.
 *
 *  🛑 THE PANEL IS TWO WORKING FORMS, and which one answers depends on timing.
 *  Astro renders the markup server-side and the `<form action method>` posts on
 *  its own without a bundle — the scripting-off path this route is deliberately
 *  built for — so a click that lands before React mounts NAVIGATES instead of
 *  fetching. Both roads end in the same sentence, which is the point of the
 *  design and would also let a pre-hydration click pass this test while the
 *  island's own branch went untested.
 *
 *  🛑 NOT `astro-island` LOSING ITS `ssr` ATTRIBUTE. Astro removes it as soon as
 *  it has CALLED the hydrator, and @astrojs/react hydrates inside
 *  `startTransition`, so the attribute goes before React has rendered anything:
 *  measured with the browser CPU throttled 6x, the form had no React fiber and
 *  the panel had not mounted at that moment. The pinned bar renders only once
 *  the panel's `mounted` effect has run, so it is the real event (the house
 *  rule in tests/e2e/CLAUDE.md). `attached`, not `visible`: the bar is
 *  `lg:hidden`, and this runs at desktop width. */
async function hydrated(page: Page): Promise<void> {
  await page.locator('button[aria-controls="event-booking-panel"]').waitFor({ state: "attached" });
}

/** The seats on this event, as the office sees them — `rows` is the ticket-level
 *  list the attendee screen draws. Admin-only; the caller signs the context in. */
async function seatsOn(api: APIRequestContext, eventId: string): Promise<{ id: string; email: string | null }[]> {
  const res = await api.get(`/api/events/${eventId}/attendees`);
  expect(res.ok(), "the attendee list answered — is the admin session live?").toBe(true);
  return ((await res.json()) as { rows: { id: string; email: string | null }[] }).rows;
}

/**
 * Take back a seat this spec left on a seeded event.
 *
 * 🛑 UNCONDITIONAL, AND THAT IS THE WHOLE POINT. The first version cancelled
 * `leaked` — a variable the ASSERTION assigns — so on the one run that actually
 * leaves a booking, the failure happens before the lookup and the `finally`
 * cleans nothing. Measured: pointing this spec at `origin/main` put two phantom
 * attendees on the reading group and cancelled neither. So the cleanup does its
 * own lookup and knows nothing about what the test believed.
 *
 * Cancelling is as far as the API goes (there is no ticket DELETE), which is
 * enough here: the address is unique per run, so nothing later collides with it
 * and a cancelled seat is out of the capacity arithmetic.
 */
async function releaseAnySeat(api: APIRequestContext, origin: string, eventId: string, email: string): Promise<void> {
  if (!eventId) return;
  await signInAsAdminApi(api, origin);
  for (const seat of (await seatsOn(api, eventId)).filter((s) => s.email === email)) {
    const cancelled = await api.post(`/api/bookings/${seat.id}/cancel`, {
      headers: { origin },
      data: { reason: "e2e litter from a failed event-booking-payment-unavailable run" },
    });
    expect(cancelled.ok(), "a leaked booking could not be cancelled — remove it by hand").toBe(true);
  }
}

/**
 * 🛑 BOTH ROADS INTO THE SAME REFUSAL, ONE LOAD. The JavaScript road and the
 * no-JavaScript road load the same EVENT_PATH as a signed-out visitor and read
 * the same panel's `data-event-id` off it. Nothing is written between them:
 * every write either step attempts is REFUSED by the always-400 Stripe stub,
 * and both assert that no seat persisted, so neither depends on state the other
 * left. Each road is a `test.step` named for what it shows.
 *
 * 🛑 TWO ADDRESSES, NOT ONE. `attendee()` is stamped with `Date.now()`, and two
 * calls inside one test can land in the same millisecond — which would have the
 * second step's "no seat for this address" assertion reading the first step's
 * absence. They are minted once each, and asserted distinct.
 */
test("a Stripe that refuses leaves the panel honest, the form pressable and the list empty — and a browser with no JavaScript reads the same sentence", async ({ page, request, baseURL }) => {
  // Two tests' work on one load, against a 25s file-wide default sized for one.
  test.setTimeout(2 * 25_000);
  // Arrange at the start, not in a `finally`: a reused stub log from an
  // abandoned run would hand this spec somebody else's evidence, and a Ctrl-C
  // reaches no cleanup at all (tests/e2e/CLAUDE.md).
  // A booking key of its own: signed-out bookings are limited per address, and
  // every e2e server is `::1` (tests/e2e/_client-address.ts).
  const from = await fromFreshAddress(page);
  const cleared = await page.request.delete(control);
  expect(cleared.ok(), "the Stripe stub answers its control path — is it running?").toBe(true);

  const email = attendee();
  const noScriptEmail = `noscript-${attendee()}`;
  expect(noScriptEmail, "each step needs an address of its own — see the note above").not.toBe(email);
  let eventId = "";
  try {
    await page.goto(EVENT_PATH);
    const panel = page.locator("#event-booking-panel");
    eventId = (await panel.getAttribute("data-event-id")) ?? "";
    expect(eventId, "the panel names its own event, and the cleanup needs it").toBeTruthy();

    await test.step("a Stripe that refuses leaves the panel honest, the form pressable, and the list empty", async () => {
      await hydrated(page);

      // A signed-out visitor on the public rate. The members-only tier is £0 and
      // ineligible for them, so the panel has already selected "Standard" — which
      // is what makes this a PAID booking, and so one that needs Stripe.
      await panel.getByLabel("Name", { exact: true }).fill("Ruth Calder");
      await panel.getByLabel("Email", { exact: true }).fill(email);
      const book = panel.getByRole("button", { name: /^Book · £/ });
      await expect(book, "a priced button — a free one would never reach Stripe").toBeVisible();
      // 🛑 WAIT FOR THE ANSWER, THEN GIVE THE PANEL ITS 5 SECONDS. This press
      // books a seat, asks Stripe for a Session and takes the seat back: dozens
      // of database round trips and an outbound call. Idle, that is 30 to 80 ms.
      // On a gate under heavy load it is not: measured on the production preview
      // with the box saturated, 0.6 to 2 s, and once in 90 presses 11.7 s, with
      // the sentence drawn 0.5 s after the 503 arrived. A bare 5-second wait for
      // the sentence was timing the server, and went red on it (shard 3, 18 Oct).
      // The status also tells a slow answer from a different one: a 429 here is
      // the per-address booking limit, not Stripe.
      const answered = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/api/events/${eventId}/book`);
      await book.click();
      expect((await answered).status(), "the route's answer to a Stripe refusal").toBe(503);

      // 🛑 THE SENTENCE, IN THE PANEL, WHERE THE BUTTON WAS PRESSED. On
      // `origin/main` the panel says the place is booked and the money was never
      // asked for.
      await expect(panel.getByText(SENTENCE)).toBeVisible();
      // And the form they have just filled in is still standing, with what they
      // typed still in it. A refusal that swapped the panel for a message would
      // cost them the typing as well as the place, having just advised them to try
      // again.
      await expect(book, "still pressable, because trying again is the advice we just gave").toBeEnabled();
      await expect(panel.getByLabel("Email", { exact: true })).toHaveValue(email);
      // The island answered, so the page never navigated. The form's own POST is
      // the sibling test below.
      expect(new URL(page.url()).search, "the island's fetch, not the form's POST").toBe("");

      // The request really did go to the stub — "it went red" is not evidence of
      // where it went (see _stripe-stub.ts).
      const seen = (await (await page.request.get(control)).json()) as { requests: { method: string; path: string }[] };
      expect(seen.requests.map((r) => `${r.method} ${r.path}`)).toContain("POST /v1/checkout/sessions");

      // 🛑 THE ABSENCE, WHICH IS THE WHOLE RULE: if no-one can pay, no-one
      // is booked. The seat is released, so the office opening
      // this event finds nobody new on it and nobody turns up expecting a place
      // they were told they had.
      //
      // On a separate request context, so the browser above stays a signed-out
      // visitor to the end — signing IN on that page would change who the panel
      // was rendered for.
      await signInAsAdminApi(request, baseURL!);
      const seats = await seatsOn(request, eventId);
      expect(
        seats.find((s) => s.email === email),
        "a place nobody can pay for must not be on the attendee list",
      ).toBeUndefined();
    });

    await test.step("a browser with no JavaScript lands back on the panel reading the same sentence", async () => {
      // The supported scripting-off road (see the route's own header). Its own
      // step rather than a second assertion above, because the two halves fail
      // differently: the integration suite pins the `Location` this produces, and
      // only a browser can say the flag inside it renders as anything at all.
      const res = await page.request.post(`/api/events/${eventId}/book`, {
        form: { ticketLabel: "Standard", slug: EVENT_SLUG, attendeeName: "Ruth Calder", attendeeEmail: noScriptEmail },
        // Astro's checkOrigin refuses a form POST without one, and the refusal is a
        // 403 that reads exactly like the route being broken.
        headers: { origin: baseURL!, "x-forwarded-for": from },
        maxRedirects: 0,
      });

      // 🛑 `?book=…`, NOT `?booked=1`. The flag IS the sentence: the panel reads it
      // while its state is being initialised, which is the only way a browser with
      // no bundle can be told anything at all.
      expect(res.status(), "a Stripe refusal is an answer, not an error page").toBe(303);
      expect(res.headers()["location"]).toBe(`${EVENT_PATH}?book=payment_unavailable#event-booking-panel`);

      await page.goto(`${EVENT_PATH}?book=payment_unavailable`);
      const flagged = page.locator("#event-booking-panel");
      await expect(flagged.getByText(SENTENCE)).toBeVisible();
      await expect(flagged.getByRole("button", { name: /^Book · £/ }), "the form is still there to press again").toBeVisible();

      await signInAsAdminApi(request, baseURL!);
      expect(
        (await seatsOn(request, eventId)).find((s) => s.email === noScriptEmail),
        "the scripting-off road releases the seat too",
      ).toBeUndefined();
    });
  } finally {
    // Both steps' addresses, because either could have leaked one.
    await releaseAnySeat(request, baseURL!, eventId, email);
    await releaseAnySeat(request, baseURL!, eventId, noScriptEmail);
  }
});
