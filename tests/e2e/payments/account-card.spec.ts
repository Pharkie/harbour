import { expect, test } from "@playwright/test";

import { loginAsMember } from "../_auth.js";

/**
 * ADDING A CARD, WITH PAYMENTS CONFIGURED.
 *
 * 🛑 NOTHING HERE PRESSES THROUGH TO STRIPE, and that is a fact about this
 * SUITE rather than about Stripe's authentication. The key on this server is
 * fake (`sk_test_e2e_never_called`), and a fake key alone is no safety: a press
 * reaching `customers.create` would make a real request to api.stripe.com and
 * come back 401, having talked to a third party — and would protect nothing on
 * a machine that happens to have a working key set. So `playwright.config.ts`
 * points this server's client at a local stub (`STRIPE_API_BASE` →
 * tests/e2e/_stripe-stub.ts) that refuses everything in Stripe's own error
 * envelope, and `src/lib/stripe-keys.ts` THROWS on a malformed value rather
 * than falling back to the real host.
 *
 * What IS reachable, and is the branch worth the most, is the refusal Harbour
 * makes BEFORE calling Stripe at all: a tier with no `stripe_price_id` cannot
 * be subscribed to, so no card is asked for, and the screens say nothing of it
 * (no member ever sees a tier without a Price).
 *
 * 🛑 AND THAT STATE NEEDS NO ARRANGING, which is the whole reason this spec is
 * short. Nobody can write a tier's Price by hand — `stripe_price_id`
 * is written by `services/stripe-catalogue.ts` against real Stripe and by
 * nothing else — so a spec that "arranged" one would only be asserting that it
 * could not change it. The seed gives exactly ONE tier a Price
 * (`uk-member`, `price_e2e_never_called`, so the payments project can test the
 * tier filter); the STUDENT tier has none, and `loginAsMember` signs in as the
 * seeded student.
 *
 * 🛑 SO WHAT THIS SPEC TESTS IS THE FIXTURE'S TIER. Pressing the button on a
 * tier that HAS a Price reaches `customers.create`; on a tier without one the
 * refusal lands before Stripe is called, which is the branch under test. Anyone
 * re-pointing this spec at another member has to check their tier first — not
 * because the request would escape (the stub catches it) but because they would
 * then be testing a different refusal from the one the header describes.
 */
test("with a key live and no Price on the tier, the card ask refuses before Stripe and says nothing", async ({ page }) => {
  await loginAsMember(page);

  // ── the account card ────────────────────────────────────────────────────
  await expect(page.getByRole("button", { name: "Add a payment card" })).toBeVisible();
  await page.getByRole("button", { name: "Add a payment card" }).click();
  await page.waitForURL("**/account?billing=no-price");

  // 🛑 NO PAYMENTS-OFF SENTENCE. A tier without a Price exists only on a
  // payments-off beta or in dev, which no member sees, so the refusal is the
  // redirect above and the page says nothing about it.
  await expect(page.getByText(/Card payment isn.t set up/)).toHaveCount(0);
  await expect(page.getByText(/is saved\./)).toHaveCount(0);

  // ── the welcome journey's card step ─────────────────────────────────────
  await page.goto("/welcome/step/card");
  await page.getByRole("button", { name: "Add a payment card" }).click();
  await page.waitForURL("**/welcome/step/card?cards=no-price");
  await expect(page.getByText(/Card payment isn.t set up/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add a payment card" })).toBeVisible();
});
