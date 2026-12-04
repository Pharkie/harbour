import { expect, test } from "@playwright/test";

import { loginAsAdmin } from "../_auth";
import { STRIPE_STUB_CONTROL_PATH, stripeStubUrl } from "../_stripe-stub-url";
import { mailbox } from "../../../src/lib/org";

// WHAT A JOINER SEES WHEN STRIPE WILL NOT OPEN A CHECKOUT SESSION — end to end,
// through the real route, against a Stripe that really does refuse.
//
// 🛑 THE OUTAGE IS THE STUB, AND THAT IS WHY THIS SPEC CAN EXIST AT ALL.
// `tests/e2e/_stripe-stub.ts` answers every path with 400 in Stripe's own error
// envelope, and `playwright.config.ts` points this project's server at it with
// `STRIPE_API_BASE`. So the payments server has live-looking keys, a priced tier
// (the seed gives `uk-member` a Price), and a Stripe that always says no —
// which is exactly the production failure this route must not answer with a 500.
//
// 🛑 IT IS THE INTEGRATION TEST'S OTHER HALF, NOT A DUPLICATE OF IT.
// `tests/integration/join-payment-unavailable.integration.test.ts` calls
// `startJoin` with a faked SDK and asserts what the database does. This one
// presses the real form's endpoint and asserts the two things only the whole
// stack can answer: WHERE the person is sent, and WHAT the page they land on
// says. A refusal the service returns correctly and the route renders as a blank
// page is still a broken join.
//
// 🛑 ONE JOIN POST, DELIBERATELY. `/api/membership/join` is rate-limited to ten
// per IP per hour and the counter is a database row, so it outlives the run —
// `payments/stripe-stub.spec.ts` spends one of the ten as well, and a spec here
// that pressed the button three times would make repeated ad-hoc runs fail on
// the throttle and read exactly like the route being broken.

/** Unique per run: on the gate the database is re-seeded, but a bare
 *  `bunx playwright test` runs against the session's own dev database, and a
 *  fixed address there would take the REJOIN branch on the second run — a
 *  different code path from the one under test. */
const address = mailbox(`payment-refused-${Date.now()}`);

/** The sentence, from the one place it is written (src/lib/payment-refusal.ts).
 *  Typed out rather than imported: a spec that imports the string it is checking
 *  passes whatever the string says. */
const SENTENCE = "Payment could not be started. Nothing has been taken; please try again in a few minutes.";

test("a Stripe that refuses ends in an honest sentence, and no account", async ({ page, baseURL }) => {
  // Arrange at the start: a reused stub from an abandoned run would otherwise
  // hand this spec somebody else's evidence.
  const cleared = await page.request.delete(`${stripeStubUrl()}${STRIPE_STUB_CONTROL_PATH}`);
  expect(cleared.ok(), "the Stripe stub answers its control path — is it running?").toBe(true);

  let created: { id: string } | undefined;
  try {
    const res = await page.request.post("/api/membership/join", {
      form: {
        tierSlug: "uk-member",
        firstName: "Ruth",
        lastName: "Calder",
        email: address,
        password: "a few words you will remember",
      },
      // Astro's checkOrigin refuses a form POST without one, and the refusal is a
      // 403 that reads exactly like the route being broken.
      headers: { origin: baseURL! },
      maxRedirects: 0,
    });

    // 🛑 A 303 BACK TO THE FORM, NOT A 500. This is the assertion
    // `payments/stripe-stub.spec.ts` leaves to this spec; it is this spec's whole
    // subject.
    expect(res.status(), "a Stripe refusal is an answer, not an error page").toBe(303);
    expect(res.headers()["location"], "back to the page the button was pressed on, with their tier").toBe(
      "/join?tier=uk-member&error=payment_unavailable",
    );

    // The request really did go to the stub — "it went red" is not evidence of
    // where it went (see _stripe-stub.ts).
    const seen = (await (await page.request.get(`${stripeStubUrl()}${STRIPE_STUB_CONTROL_PATH}`)).json()) as { requests: { method: string; path: string }[] };
    expect(seen.requests.map((r) => `${r.method} ${r.path}`)).toContain("POST /v1/checkout/sessions");

    // And the page says so, in the house voice, where they are standing.
    await page.goto("/join?tier=uk-member&error=payment_unavailable");
    await expect(page.getByText(SENTENCE)).toBeVisible();
    // The form is still there to press again — a refusal that hid it would be a
    // dead end for somebody whose only fault was arriving during an outage.
    await expect(page.locator('form[action="/api/membership/join"]')).toHaveCount(1);

    // 🛑 AND IT IS STILL FILLED IN. A Stripe outage — or a password four
    // characters short — must not make the joiner retype their name and address
    // as well. The draft rides a
    // one-shot cookie set by the refusal; see src/lib/join-draft.ts for why not
    // the query string.
    await expect(page.locator('input[name="firstName"]')).toHaveValue("Ruth");
    await expect(page.locator('input[name="lastName"]')).toHaveValue("Calder");
    await expect(page.locator('input[name="email"]')).toHaveValue(address);
    await expect(page.locator('input[name="marketingOptIn"]'), "they did not tick it, and it must not be ticked for them").not.toBeChecked();
    // 🛑 NEVER THE PASSWORD. It is the one field worth stealing and the cheapest
    // to type again.
    await expect(page.locator('input[name="password"]')).toHaveValue("");

    // One-shot: the cookie is read and deleted as the page renders, so a later
    // visit is a clean form rather than yesterday's attempt.
    await page.goto("/join?tier=uk-member");
    await expect(page.locator('input[name="firstName"]')).toHaveValue("");

    // 🛑 THE ABSENCE. The whole point of the Stripe call coming before the writes:
    // no member, so no credential and no `pending` membership either, and the
    // address is still free to join with.
    await loginAsAdmin(page);
    const people = (await (await page.request.get("/api/members")).json()) as { members: { id: string; email: string }[] };
    created = people.members.find((m) => m.email === address);
    expect(created, "a refused join must leave no account behind — that is what the fix is").toBeUndefined();
  } finally {
    // Only reachable when the assertion above already failed, and then only to
    // keep a half-made account out of the next run's People list. Archiving is
    // as far as the API goes (there is no member DELETE), which is enough: the
    // address is unique per run, so nothing later collides with it.
    if (created) {
      const filed = await page.request.post(`/api/members/${created.id}/filing`, {
        headers: { origin: baseURL! },
        data: { action: "archive", reason: "e2e litter from a failed join-payment-unavailable run" },
      });
      expect(filed.ok(), "the leaked account could not be filed away — remove it by hand").toBe(true);
    }
  }
});
