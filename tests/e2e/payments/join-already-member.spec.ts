import { expect, test } from "@playwright/test";

import { loginAsLapsedMember, loginAsQualifiedMember } from "../_auth";
import { STRIPE_STUB_CONTROL_PATH, stripeStubUrl } from "../_stripe-stub-url";

// A MEMBER WHO HAS ALREADY PAID FOR THIS YEAR CANNOT BUY A SECOND MEMBERSHIP.
//
// 🛑 NOT ONLY A LIVE SUBSCRIPTION. The harm is a second subscription whose
// settlement cancels the first, with the unused months neither refunded nor
// recorded — and a membership imported from WordPress has no subscription at
// all: it is `manual`, with a renewal date and nothing collecting on it, which
// is ~700 people at cut-over. A refusal keyed on a live subscription alone would
// show a UK member paid up nine months ahead "Join the Society." with a Join
// button on his own tier, then a /join page quoting £50 with no word that he
// was a member, and let the press reach Stripe.
//
// 🛑 IT NEEDS THE PAYMENTS SERVER: without a key every Join button is disabled
// and /join refuses everybody, so this refusal can only be seen with one. The
// stub refuses every request, so the one assertion that matters — nothing was
// asked of Stripe — is made on what the stub SAW.
//
// 🛑 ONE JOIN POST. `/api/membership/join` is rate-limited to ten per IP per
// hour on a database row that outlives the run; this project already spends two
// (`stripe-stub.spec.ts`, `join-payment-unavailable.spec.ts`).

test("a current member is offered their account, not a second membership", async ({ page, baseURL }) => {
  // The QUALIFIED member, not `loginAsMember`: that one is the student, on a
  // different tier and a different journey. This is an active UK membership,
  // paid up, with no subscription behind it, which is the shape every
  // WordPress import arrives in.
  await loginAsQualifiedMember(page);

  // ── /membership: no Join on the tier they hold ──────────────────────────
  await page.goto("/membership");
  // Matched on the card's text: the card is what names the tier.
  const ownCard = page.locator("[data-tier-card]").filter({ hasText: "Your account" });
  await expect(ownCard, "exactly one card is theirs").toHaveCount(1);
  await expect(ownCard.getByRole("link", { name: "Join" }), "the card for the membership they are on must not offer it again").toHaveCount(0);
  // The control is the second test, not another card here: with a key live the
  // page renders only tiers that carry a Stripe Price, and the seed gives one to
  // `uk-member` alone — so "some other tier still offers Join" is not a fact
  // this fixture can state, and the lapsed member below is what stops this being
  // "a page that had stopped offering anything".

  // ── /join: says so, and shows no price and no form ──────────────────────
  await page.goto("/join?tier=uk-member");
  await expect(page.getByText(/You’re already a member\. Your membership runs to \d/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Your account →" })).toBeVisible();
  // 🛑 NO PRICE ON A PAGE THAT IS REFUSING, and no button to press. "£50 · PER
  // YEAR · RENEWS AUTOMATICALLY" in the largest type on the screen is the one
  // thing a reader remembers off a page that has just declined to sell them
  // anything.
  await expect(page.getByText("per year · renews automatically")).toHaveCount(0);
  await expect(page.locator('form[action="/api/membership/join"]')).toHaveCount(0);

  // ── and the POST behind it refuses, with Stripe never asked ─────────────
  const cleared = await page.request.delete(`${stripeStubUrl()}${STRIPE_STUB_CONTROL_PATH}`);
  expect(cleared.ok(), "the Stripe stub answers its control path — is it running?").toBe(true);

  const res = await page.request.post("/api/membership/join", {
    form: { tierSlug: "uk-member" },
    // Astro's checkOrigin refuses a form POST without one, and the refusal is a
    // 403 that reads exactly like the route being broken.
    headers: { origin: baseURL! },
    maxRedirects: 0,
  });
  expect(res.status()).toBe(303);
  expect(res.headers()["location"]).toBe("/join?tier=uk-member&error=already_member");

  const seen = (await (await page.request.get(`${stripeStubUrl()}${STRIPE_STUB_CONTROL_PATH}`)).json()) as { requests: { method: string; path: string }[] };
  expect(seen.requests.map((r) => `${r.method} ${r.path}`), "a stale tab must not open a Checkout Session for a member who has paid").not.toContain(
    "POST /v1/checkout/sessions",
  );
});

test("a former member is still offered the way back", async ({ page }) => {
  // 🛑 THE OTHER HALF, OR THE RULE ABOVE IS JUST "NOBODY MAY JOIN". A lapsed
  // membership is not a live one, so rejoining is untouched: the price, the form
  // and the button are all where they were.
  await loginAsLapsedMember(page);

  await page.goto("/join?tier=uk-member");
  await expect(page.getByText(/You’re already a member/)).toHaveCount(0);
  await expect(page.getByText("per year · renews automatically")).toBeVisible();
  await expect(page.locator('form[action="/api/membership/join"]')).toHaveCount(1);

  await page.goto("/membership");
  await expect(page.locator("[data-tier-card]").filter({ hasText: "Your account" }), "no tier is theirs any more").toHaveCount(0);
  await expect(page.getByRole("link", { name: "Join: UK member" }), "and the card the member above lost is still on sale to them").toBeVisible();
});
