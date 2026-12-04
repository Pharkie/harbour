import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// People → Membership tiers: the office adds a tier, features it on the
// Membership page, and reorders the tiers from the keyboard; /membership follows.
//
// A tier cannot be deleted (decision 1), so this spec reuses the tier a previous
// run left, and its `finally` takes it off sale and restores the seeded order.
// It does not archive the tier: an archived tier is read-only, so the next run
// could not reset it.

const SLUG = "e2e-membership-tier";
const NAME = "E2E membership tier";

type Row = {
  id: string;
  slug: string;
  name: string;
  active: boolean;
  publicJoinable: boolean;
  joinable: boolean;
  featuredOnMembershipPage: boolean;
};

const origin = (page: Page) => new URL(page.url()).origin;

async function tierRows(page: Page): Promise<Row[]> {
  const r = await page.request.get("/api/membership-tiers/manage");
  expect(r.status(), "GET /api/membership-tiers/manage").toBe(200);
  return ((await r.json()) as { tiers: Row[] }).tiers;
}

/**
 * Puts UK member back above International member when a killed run left them
 * flipped, so the order this spec restores to is the seed's and not the last
 * run's. Scoped to that one inversion, which only this spec makes, so it cannot
 * undo a reorder the office meant.
 */
async function repairSeededPair(page: Page): Promise<void> {
  const rows = await tierRows(page);
  const uk = rows.findIndex((t) => t.slug === "uk-member");
  const intl = rows.findIndex((t) => t.slug === "intl-member");
  if (uk < 0 || intl < 0 || uk < intl) return;

  const ids = rows.map((t) => t.id);
  [ids[uk], ids[intl]] = [ids[intl]!, ids[uk]!];
  const res = await page.request.put("/api/membership-tiers", { headers: { origin: origin(page) }, data: { ids } });
  expect(res.status(), "arrange: put UK member back above International member").toBe(200);
}

const nameOf = (slug: string): string => (slug === "uk-member" ? "UK member" : "International member");

test("add a tier, feature it on the Membership page, and reorder the tiers from the keyboard", async ({ page }) => {
  test.slow(); // a sign-in, three admin loads and three public ones

  await loginAsAdmin(page);
  await repairSeededPair(page);
  const before = await tierRows(page);
  const originalOrder = before.map((t) => t.id);
  const leftover = before.find((t) => t.slug === SLUG);
  if (leftover) {
    const r = await page.request.patch(`/api/membership-tiers/${leftover.id}`, {
      headers: { origin: origin(page) },
      data: { name: NAME, pricePennies: 0, billingInterval: "year", active: true, publicJoinable: true, featuredOnMembershipPage: false },
    });
    expect(r.status(), "arrange: reset the tier a previous run left").toBe(200);
  }

  try {
    await page.goto("/admin/membership-tiers");
    await expect(page.getByRole("heading", { name: "Membership tiers", level: 1 })).toBeVisible();
    await expect(page.locator("[data-tier-row]").first()).toBeVisible();

    // ── Add it ──────────────────────────────────────────────────────────────
    if (!leftover) {
      await page.getByRole("button", { name: "Add a tier" }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await dialog.getByLabel("Name", { exact: true }).fill(NAME);
      // The slug fills itself from the name by the rule the service re-runs on
      // the way in; `/join?tier=…` and saved views are built on it.
      await expect(dialog.getByLabel("Slug", { exact: true })).toHaveValue(SLUG);
      await dialog.getByLabel("Price (£)", { exact: true }).fill("0");
      await dialog.getByRole("button", { name: "Add tier" }).click();
      await expect(dialog).toBeHidden();
    }
    await expect(page.locator(`[data-tier-row="${NAME}"]`)).toBeVisible();

    // ── Feature it, and the Membership page draws its card ──────────────────
    await page.getByRole("button", { name: `Edit ${NAME}` }).click();
    const edit = page.getByRole("dialog");
    await expect(edit.getByRole("heading", { name: NAME })).toBeVisible();
    await edit.getByLabel("Feature on the Membership page").check();
    await edit.getByRole("button", { name: "Save tier" }).click();
    await expect(edit).toBeHidden();

    await page.goto("/membership");
    await expect(page.locator(`[data-tier-card="${NAME}"]`).getByRole("heading", { name: NAME })).toBeVisible();

    // ── Reorder from the keyboard, and the Membership page follows ──────────
    // The two seeded tiers /membership has cards for; which is first comes from
    // the API, because the office owns the order.
    const publicPair = (rows: Row[]) => rows.filter((t) => t.slug === "uk-member" || t.slug === "intl-member").map((t) => t.slug);
    const cardOrder = () => page.locator("[data-tier-card]").evaluateAll((els) => els.map((e) => e.getAttribute("data-tier-card") ?? ""));
    const startPair = publicPair(await tierRows(page));
    expect(startPair, "the seed has both tiers /membership has cards for").toHaveLength(2);
    expect((await cardOrder()).filter((n) => startPair.map(nameOf).includes(n))).toEqual(startPair.map(nameOf));

    // The arrows are the reorder control a keyboard can drive. Pressed until the
    // pair flips, bounded, because how far apart the two sit is the seed's
    // business and this spec's own tier is in the same list.
    await page.goto("/admin/membership-tiers");
    await expect(page.locator("[data-tier-row]").first()).toBeVisible();
    let flipped = startPair;
    for (let press = 0; press < 8 && flipped[0] !== startPair[1]; press++) {
      await page.getByRole("button", { name: `Move ${nameOf(startPair[1]!)} up` }).focus();
      await Promise.all([
        page.waitForResponse((r) => r.url().includes("/api/membership-tiers") && r.request().method() === "PUT"),
        page.keyboard.press("Enter"),
      ]);
      flipped = publicPair(await tierRows(page));
    }
    expect(flipped, "the arrows put the second tier above the first").toEqual([startPair[1], startPair[0]]);

    await page.goto("/membership");
    expect((await cardOrder()).filter((n) => flipped.map(nameOf).includes(n))).toEqual(flipped.map(nameOf));
  } finally {
    // The reorder endpoint takes every tier, so anything this run added parks
    // at the end and the seeded rows go back where they were.
    const present = (await tierRows(page)).map((t) => t.id);
    const restoreOrder = [...originalOrder.filter((id) => present.includes(id)), ...present.filter((id) => !originalOrder.includes(id))];
    const restore = await page.request.put("/api/membership-tiers", { headers: { origin: origin(page) }, data: { ids: restoreOrder } });
    expect(restore.status(), "cleanup: restore the tier order").toBe(200);

    const mine = (await tierRows(page)).find((t) => t.slug === SLUG);
    if (mine) {
      const off = await page.request.patch(`/api/membership-tiers/${mine.id}`, {
        headers: { origin: origin(page) },
        data: { active: false, publicJoinable: false, featuredOnMembershipPage: false },
      });
      expect(off.status(), "cleanup: take the test tier off sale").toBe(200);
    }

    const after = await tierRows(page);
    expect(after.filter((t) => originalOrder.includes(t.id)).map((t) => t.id), "the seeded tiers are back in their own order").toEqual(originalOrder);
    expect(after.find((t) => t.slug === SLUG), "the test tier is off sale, so it is out of /join, /membership and every picker").toMatchObject({
      active: false,
      publicJoinable: false,
      joinable: false,
      featuredOnMembershipPage: false,
    });
  }
});
