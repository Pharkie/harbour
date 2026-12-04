import { expect, type Browser } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

/**
 * THE OFFICE'S SWITCH, DRIVEN THE WAY THE OFFICE DRIVES IT.
 *
 * 🛑 THE FREE FIRST YEAR IS OFF IN THE SEED: a free first year for student
 * members is undecided, and a student pays £35 a year as a discounted rate. So
 * no tier is seeded with the offer, and a spec that needs one turns it on for
 * itself and off again — which is also the only honest way to test a setting:
 * a fixture that arrives switched on tests one of its two states and calls it
 * the feature.
 *
 * Through the real PATCH the tiers dialog makes, not an UPDATE against the
 * database: this is the round trip an office actually performs, and a screen
 * that saved the tick and reopened clear would pass a direct write and fail a
 * person.
 *
 * 🛑 IT READS THE VALUE BACK. A cleanup that quietly does nothing passes every
 * time, and this one carries a worse failure than litter: leaving the offer ON
 * hands every later spec — and the next session's dev database — a Society
 * that gives a year away.
 */
export const FREE_YEAR_TIER_SLUG = "student";

type TierRow = { id: string; slug: string; name: string; introductoryFreeMonths: number | null };

export async function setFreeFirstYear(browser: Browser, on: boolean): Promise<void> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  try {
    await loginAsAdmin(page);
    const tier = await studentTier(page);
    const r = await page.request.patch(`/api/membership-tiers/${tier.id}`, {
      headers: { origin: new URL(page.url()).origin },
      // 12, not `FREE_FIRST_YEAR_MONTHS`: a test that imported the constant the
      // screen writes would agree with the screen about a number neither of them
      // had checked. The offer is "a free first YEAR", and twelve is what that
      // means on this side of the round trip.
      data: { introductoryFreeMonths: on ? 12 : null },
    });
    expect(r.status(), `PATCH the ${FREE_YEAR_TIER_SLUG} tier's free first year ${on ? "on" : "off"}`).toBe(200);

    const after = await studentTier(page);
    expect(after.introductoryFreeMonths, `the ${FREE_YEAR_TIER_SLUG} tier's free first year is now ${on ? "12 months" : "off"}`).toBe(on ? 12 : null);
  } finally {
    await ctx.close();
  }
}

/** The seeded Student tier, as the tiers screen's own endpoint reports it. */
async function studentTier(page: Parameters<typeof loginAsAdmin>[0]): Promise<TierRow> {
  const list = await page.request.get("/api/membership-tiers/manage");
  expect(list.status(), "GET /api/membership-tiers/manage").toBe(200);
  const { tiers } = (await list.json()) as { tiers: TierRow[] };
  const tier = tiers.find((t) => t.slug === FREE_YEAR_TIER_SLUG);
  expect(
    tier,
    `the seed's "${FREE_YEAR_TIER_SLUG}" tier must exist for the free-year specs to have anything to switch.\n` +
      "Repair: bun run test:db:clean --mine --drop && bun run db:worktree",
  ).toBeTruthy();
  return tier!;
}
