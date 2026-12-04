import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "../_auth";

// JOINING, WITH PAYMENTS CONFIGURED: against the server that has the key
// (`playwright.config.ts` passes it to the payments `webServer` only, and the
// `chromium` project excludes `payments/`).
//
// 🛑 A KEY DOES NOT MAKE EVERY TIER JOINABLE. `listMembershipPageTiers`
// (src/services/membership.ts) filters out every tier with no
// `stripe_price_id` ONCE STRIPE IS LIVE, so on a database whose tiers
// carry no Price, turning the key on empties the Membership page completely.
//
// That is correct (decision 9: a tier with no Price cannot be joined, so it
// must not be offered), and it is the single most alarming thing about
// switching the beta to test keys: the page goes blank and reads exactly like a
// broken deploy. docs/stripe-go-live.md's "Test mode on the beta" covers the
// Prices; this is the behaviour, pinned, so nobody has to rediscover it on the
// day.
//
// So the spec reads the Price the SEED arranges rather than making one: a
// tier's Price is created by Harbour on save and nothing else writes the
// column, and this server's key must never reach Stripe, so the seed gives UK a
// Price (`price_e2e_never_called`) and International none — both sides of the
// filter, side by side. Nothing completes a checkout: the key is fake and no
// test presses through to Stripe.

type Tier = { id: string; slug: string; name: string; stripePriceId?: string | null };

// `/api/membership-tiers` serves the tier VOCABULARY — slug, name, price — and
// carries neither the id nor the Price. `manage` is the whole row, which is what
// the office's own screen reads.
const tiersOf = async (page: Page): Promise<Tier[]> => ((await (await page.request.get("/api/membership-tiers/manage")).json()) as { tiers: Tier[] }).tiers;

test("a tier is offered once it has a Stripe Price, and not before", async ({ page }) => {
  await loginAsAdmin(page);
  const tiers = await tiersOf(page);
  const uk = tiers.find((t) => t.slug === "uk-member");
  const intl = tiers.find((t) => t.slug === "intl-member");
  expect(uk?.stripePriceId, "the seed gives UK member a Price").toBe("price_e2e_never_called");
  expect(intl?.stripePriceId ?? null, "and International none, so the absence below means something").toBeNull();

  // 🛑 SIGNED OUT FOR THE PAGE ITSELF. The tier rows above need the office's
  // session; the SHOP WINDOW is about somebody who could join, and a current
  // member is not offered the tier they are already on — and the seeded
  // superadmin holds an active UK membership. So signed in, this page correctly
  // draws "Your account →" where the assertion below looks for Join, and the spec
  // would be measuring the wrong reader.
  await page.context().clearCookies();
  await page.goto("/membership");
  await expect(page.getByRole("heading", { name: "Join the Society." })).toBeVisible();

  // 🛑 THE ABSENCE. With a key and no Price the card is not merely disabled — it
  // is not on the page at all.
  await expect(page.locator('[data-tier-card="International member"]')).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Join: International member" })).toHaveCount(0);

  // The presence: a priced tier is offered and joinable.
  await expect(page.locator('[data-tier-card="UK member"]')).toBeVisible();
  await expect(page.getByRole("link", { name: "Join: UK member" })).toHaveAttribute("href", "/join?tier=uk-member");
});

test("/join offers the form, and says the next step is payment", async ({ page }) => {
  // Signed out, because a signed-in admin is not who this page is for and
  // `couldJoinFree` reads the session. UK member carries the seeded Price.
  await page.goto("/join?tier=uk-member");
  await expect(page.getByRole("heading", { name: /UK member/i })).toBeVisible();

  // The form exists and its button names what happens next. A priced tier says
  // "Continue to payment →"; a free-first-year tier says "Apply for a free
  // first year", which is `free-first-year.spec.ts`'s subject and not this
  // one's.
  await expect(page.locator('form[action="/api/membership/join"]')).toHaveCount(1);
  await expect(page.getByRole("button", { name: /Continue to payment/ })).toBeVisible();
});
