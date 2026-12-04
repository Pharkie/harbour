import { expect, test } from "@playwright/test";

import { FAT_MEMBERS, arrangeFatRegister, removeFatRegister, shownName } from "./_fat-register";
import { box, countLine, geoState, geoUp, lineText, outageName, rows, search, setGeo } from "./_fat";

// When a lookup service is down (docs/find-a-therapist-spec.md, 2.4 and 2.5),
// and the suggestions as you type (1.5), which reach postcodes.io through
// Harbour. The fake geocoder (tests/e2e/_fat-geo.ts) is switched per test and
// put back in afterEach.
//
// 🛑 EVERY OUTAGE TEST TYPES A PLACE NO SPEC HAS EVER FOUND. A success is
// stored durably and a failure never is, so a place once found is answered
// from the store with the geocoder down. `outageName()` invents one per run
// ("Dentonx" and five letters), which the fakes answer as a town at Denton's
// centre. The suggestions specs use prefixes no other spec types, for the same
// reason (the endpoint caches by prefix for a day).

test.use({ viewport: { width: 1280, height: 900 } });
test.beforeAll(arrangeFatRegister);
test.afterAll(removeFatRegister);
test.afterEach(async ({ request }) => {
  await geoUp(request);
});

const M = FAT_MEMBERS;

for (const mode of ["timeout", "429"] as const) {
  test(`§10.2 Denton with the geocoder down (${mode}): the degraded line, then a place search again once it recovers`, async ({ page, request }) => {
    const place = outageName();
    await setGeo(request, { nominatim: mode });
    const started = Date.now();
    await search(page, place);
    expect(Date.now() - started, "the search waits about 3 seconds, no longer").toBeLessThan(8000);
    await expect(countLine(page)).toHaveText(`Place search isn't working just now. Showing therapists whose details match “${place}”.`);
    await expect(rows(page)).toHaveCount(0);
    await expect(page.getByLabel("Sort results"), "no Sort over an empty list").toBeHidden();

    await geoUp(request);
    await search(page, place);
    // Nothing was cached: it is a place search now.
    expect(await lineText(page)).not.toMatch(/isn't working/);
    expect(await lineText(page)).toContain(place);
    expect(await rows(page).count()).toBeGreaterThan(0);
  });
}

test("§2.4 at most 3 geocoder calls fit the deadline; a fourth is never made", async ({ page, request }) => {
  await setGeo(request, { nominatim: "slow", clearCalls: true });
  // Four candidate word sets (whole, last, first, last two), none of them known.
  const words = Array.from({ length: 4 }, () => outageName().slice(7)).join(" ");
  const started = Date.now();
  await search(page, words);
  expect(Date.now() - started).toBeLessThan(8000);
  const { calls } = await geoState(request);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.length, "never a fourth call").toBeLessThanOrEqual(3);
});

test("§10.2 N5 2TX with postcodes.io down: We couldn't look up postcodes just now, over the full list", async ({ page, request }) => {
  await page.goto("/find-a-therapist");
  const all = await rows(page).count();
  await setGeo(request, { postcodes: "down" });
  // N1 9GU is this test's alone, so no cache answers it (_fat-places.ts, POSTCODES).
  await search(page, "N1 9GU");
  await expect(countLine(page)).toHaveText("We couldn't look up postcodes just now.");
  await expect(rows(page)).toHaveCount(all);
  await expect(page.getByText(/couldn't find the postcode/)).toHaveCount(0);
});

test.describe("§1.5 suggestions while typing", () => {
  const list = (page: import("@playwright/test").Page) => page.getByRole("listbox");

  test("§10.2 Suggestions with postcodes.io down: no Places group; Therapists and Topics show", async ({ page, request }) => {
    await page.goto("/find-a-therapist");
    await setGeo(request, { postcodes: "down" });
    await box(page).pressSequentially("Gri", { delay: 50 });
    await expect(list(page)).toBeVisible();
    await expect(list(page).getByText("Places", { exact: true })).toHaveCount(0);
    await expect(list(page).getByText("Therapists", { exact: true })).toBeVisible();
    await expect(list(page).getByRole("option", { name: new RegExp(shownName(M.gwenGriffin)) })).toBeVisible();
    await expect(list(page).getByText("Topics", { exact: true })).toBeVisible();
    await expect(list(page).getByRole("option", { name: /grief/i })).toBeVisible();
  });

  test("§10.2 \"Rich\" typed: the first Places row is Richmond upon Thames, the same as Enter on Richmond", async ({ page }) => {
    await search(page, "Richmond");
    const enter = await lineText(page);
    await page.goto("/find-a-therapist");
    await box(page).pressSequentially("Rich", { delay: 50 });
    await expect(list(page)).toBeVisible();
    const first = list(page).getByRole("option").first();
    await expect(first).toHaveText(/^Richmond upon Thames/);
    await box(page).press("ArrowDown");
    await expect(box(page)).toHaveValue(/^Richmond upon Thames/);
    await Promise.all([page.waitForURL(/[?&]q=/), box(page).press("Enter")]);
    await expect(countLine(page)).toHaveText(enter);
  });

  test("§1.5 from the second letter, at most 8 rows; Down and Up wrap; Escape closes; nothing from one letter", async ({ page }) => {
    await page.goto("/find-a-therapist");
    await box(page).pressSequentially("K", { delay: 50 });
    await page.waitForTimeout(400);
    await expect(list(page)).toBeHidden();
    await box(page).pressSequentially("n", { delay: 50 });
    await expect(list(page)).toBeVisible();
    const options = list(page).getByRole("option");
    const n = await options.count();
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual(8);
    await box(page).press("ArrowUp");
    await expect(options.last()).toHaveAttribute("aria-selected", "true");
    await box(page).press("ArrowDown");
    await expect(options.first()).toHaveAttribute("aria-selected", "true");
    await box(page).press("Escape");
    await expect(list(page)).toBeHidden();
  });

  test("§1.5 no visitor keystroke reaches a third party: suggestions come from Harbour", async ({ page }) => {
    const outside: string[] = [];
    page.on("request", (r) => {
      const host = new URL(r.url()).hostname;
      if (!["localhost", "127.0.0.1"].includes(host) && /postcodes|nominatim|openstreetmap/.test(host)) outside.push(r.url());
    });
    await page.goto("/find-a-therapist");
    await box(page).pressSequentially("Kno", { delay: 50 });
    await expect(list(page)).toBeVisible();
    expect(outside).toEqual([]);
  });
});
