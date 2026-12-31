import { expect, test } from "@playwright/test";

import { FAT_MEMBERS, arrangeFatRegister, removeFatRegister, shownName } from "./_fat-register";
import { box, expectMapFitted, lineText, open, readPlaceLine, readRows, search, searchPin } from "./_fat";

// Find a Therapist's place and postcode searches in a browser:
// docs/find-a-therapist-spec.md, sections 1.2 to 2.3 and 8, the rows of
// section 10 marked "browser". What a search is taken to mean, the count line
// and who is in are the server table's rows
// (tests/integration/find-a-therapist-search-table.integration.test.ts); these
// keep what only a page shows: the map's pins and fit, the box after Enter,
// Use my location, and reload.
//
// Places come from tests/e2e/_fat-geo.ts, a fake Nominatim and postcodes.io
// answering from tests/e2e/_fat-places.ts. The synthetic people are
// tests/e2e/_fat-register.ts.

test.use({ viewport: { width: 1280, height: 900 } });
test.beforeAll(arrangeFatRegister);
test.afterAll(removeFatRegister);

const M = FAT_MEMBERS;

test("§10.1 London: typed and Entered, the map draws one pin named London and fits the results", async ({ page }) => {
  await search(page, "London");
  expect((await readPlaceLine(page, "London")).form).toBe("in");
  await expect(searchPin(page, "London")).toHaveCount(1);
  await expectMapFitted(page);
});

test("§10.1 N52TX: the box tidies it to N5 2TX, and two people at one postcode are two steady pins", async ({ page }) => {
  await search(page, "N52TX");
  await expect(box(page)).toHaveValue("N5 2TX");
  await expect(searchPin(page, "N5 2TX")).toHaveCount(1);
  const pins = async () => {
    const data = JSON.parse((await page.locator("#dir-map-data").textContent()) ?? "{}") as { members: { id: string; places: { lat: number; lng: number }[] }[] };
    const at = async (who: string) => {
      const id = await page.locator("a[data-row]").filter({ hasText: who }).getAttribute("data-member-id");
      return data.members.find((p) => p.id === id)?.places.map((p) => [p.lat, p.lng]);
    };
    return [await at(shownName(M.annaKnowles)), await at(shownName(M.tamsinHarrow))];
  };
  const first = await pins();
  expect(first[0], "Anna Knowles has a pin").toBeTruthy();
  expect(first[1], "Tamsin Harrow has a pin").toBeTruthy();
  expect(first[0], "two people at one postcode are two pins").not.toEqual(first[1]);
  await page.reload();
  expect(await pins(), "each in the same spot on every visit").toEqual(first);
});

test("§10.2 Kent: a county with 2 inside and the nearest outside it, the map fitted to all of them", async ({ page }) => {
  await search(page, "Kent");
  expect((await readPlaceLine(page, "Kent")).form).toBe("in-showing");
  await expectMapFitted(page);
});

test("§10.2 Use my location at 51.559, -0.093: near your location", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 51.559, longitude: -0.093 });
  await page.goto("/find-a-therapist");
  await Promise.all([page.waitForURL(/[?&]lat=/), page.getByRole("button", { name: /Use my location/ }).click()]);
  const line = await readPlaceLine(page, "your location");
  expect(line.form).toBe("near");
  expect(line.rows.slice(0, 4).map((r) => r.name)).toEqual(expect.arrayContaining([shownName(M.annaKnowles)]));
});

test("§10.2 Reload any row: the same result in the same order", async ({ page }) => {
  for (const q of ["London", "Kent", "N5 2TX"]) {
    await open(page, q);
    const before = { line: await lineText(page), rows: await readRows(page) };
    await page.reload();
    expect({ line: await lineText(page), rows: await readRows(page) }).toEqual(before);
  }
});
