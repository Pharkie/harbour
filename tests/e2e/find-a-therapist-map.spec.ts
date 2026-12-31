import { expect, test, type Page } from "@playwright/test";

import { FAT_MEMBERS, arrangeFatRegister, removeFatRegister, shownName } from "./_fat-register";
import { box, countLine, lineText, names, open, readRows, rows, searchPin, tick } from "./_fat";

// The map's "Search this area": docs/find-a-therapist-spec.md, section 5.4, and
// the rows of section 10 that press it. Pressing it keeps the text (a topic
// keeps filtering, a place keeps its pin), keeps the ticks, and is a page load
// whose address names the area. Panning alone changes nothing.
//
// The spec's view is 51.50 to 51.60 N, 0.20 W to 0.00. The test presses the
// real button after a drag, then moves the area in the address it lands on to
// exactly that view, whatever else the address carries.

test.use({ viewport: { width: 1280, height: 900 } });
test.beforeAll(arrangeFatRegister);
test.afterAll(removeFatRegister);

const M = FAT_MEMBERS;
const VIEW = { south: 51.5, west: -0.2, north: 51.6, east: 0.0 };

async function drag(page: Page) {
  const map = page.getByLabel("Map of members");
  await expect(map).toHaveAttribute("data-pins", /\d/);
  const b = (await map.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 120, b.y + b.height / 2 + 20, { steps: 8 });
  await page.mouse.up();
}

/** Press Search this area, then put the spec's view in the address it landed on. */
async function searchThisArea(page: Page) {
  await drag(page);
  const button = page.getByRole("button", { name: "Search this area" });
  await expect(button).toBeVisible();
  const before = page.url();
  await Promise.all([page.waitForURL((u) => u.href !== before), button.click()]);
  const url = new URL(page.url());
  const key = [...url.searchParams.keys()].find((k) => /^-?[\d.]+,-?[\d.]+,-?[\d.]+,-?[\d.]+$/.test(url.searchParams.get(k) ?? ""));
  expect(key, "the area is in the address").toBeTruthy();
  url.searchParams.set(key!, `${VIEW.south},${VIEW.west},${VIEW.north},${VIEW.east}`);
  await page.goto(url.toString());
  await expect(countLine(page)).not.toBeEmpty();
}

test("§10.1 sex, then Search this area: the box keeps sex, the topic still filters, no search pin", async ({ page }) => {
  await open(page, "sex");
  await searchThisArea(page);
  await expect(box(page)).toHaveValue("sex");
  await expect(countLine(page)).toHaveText("1 therapist in this area");
  expect(await names(page)).toEqual([shownName(M.hesterHayes)]);
  await expect(searchPin(page, "sex")).toHaveCount(0);
});

test("§10.1 N5 2TX, then Search this area: the box keeps it, the pin stays, rows nearest the pin", async ({ page }) => {
  await open(page, "N5 2TX");
  await searchThisArea(page);
  await expect(box(page)).toHaveValue("N5 2TX");
  await expect(countLine(page)).toHaveText(/^\d+ therapists in this area$/);
  await expect(searchPin(page, "N5 2TX")).toHaveCount(1);
  const list = await readRows(page);
  const miles = list.map((r) => r.miles);
  expect(miles.every((d) => d != null), "map-area rows show miles from the search's pin").toBe(true);
  expect(miles).toEqual([...miles].sort((a, b) => a! - b!));
  expect(list.slice(0, 2).map((r) => r.name).sort()).toEqual([shownName(M.annaKnowles), shownName(M.tamsinHarrow)].sort());
});

test("§10.2 anxiety London, then Search this area: 1 therapist in this area, the London pin stays", async ({ page }) => {
  await open(page, "anxiety London");
  await searchThisArea(page);
  await expect(box(page)).toHaveValue("anxiety London");
  await expect(countLine(page)).toHaveText("1 therapist in this area");
  expect(await names(page)).toEqual([shownName(M.hesterHayes)]);
  await expect(searchPin(page, "London")).toHaveCount(1);
});

test("§10.2 Search this area with no search: N therapists in this area, no miles", async ({ page }) => {
  await page.goto("/find-a-therapist");
  await searchThisArea(page);
  await expect(countLine(page)).toHaveText(/^\d+ therapists in this area$/);
  expect((await readRows(page)).every((r) => r.miles == null)).toBe(true);
});

test("§10.2 N5 2TX, tick UKCP, then Search this area: the text and the tick are kept", async ({ page }) => {
  await open(page, "N5 2TX");
  await tick(page, "reg", "UKCP");
  await searchThisArea(page);
  await expect(box(page)).toHaveValue("N5 2TX");
  expect(new URL(page.url()).searchParams.getAll("reg")).toEqual(["UKCP"]);
  await expect(countLine(page)).toHaveText(/^\d+ therapists? in this area$/);
  expect((await readRows(page)).every((r) => r.detail.startsWith("UKCP"))).toBe(true);
});

test("§10.2 Pan, don't press Search this area, reload: the search as it was", async ({ page }) => {
  await open(page, "N5 2TX");
  const before = { line: await lineText(page), rows: await names(page) };
  await drag(page);
  await expect(rows(page)).toHaveCount(before.rows.length);
  await page.reload();
  expect({ line: await lineText(page), rows: await names(page) }).toEqual(before);
  await expect(page.getByRole("button", { name: "Search this area" })).toBeHidden();
});

test("§5.4 Enter in the box returns to the search's own area", async ({ page }) => {
  await open(page, "N5 2TX");
  const own = await lineText(page);
  await searchThisArea(page);
  await Promise.all([page.waitForURL(/./), box(page).press("Enter")]);
  await expect(countLine(page)).toHaveText(own);
});

// The map is sent no names: it reads each therapist from their list row.
test("§5 the phone's full-screen map lists the therapists as the list's rows say them, after a tick too", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "N5 2TX");
  // The built page puts the avatar's script inside the first row that draws one.
  const squash = (els: Element[]) =>
    els.map((el) => {
      const row = el.cloneNode(true) as Element;
      row.querySelectorAll("script").forEach((s) => s.remove());
      return (row.textContent ?? "").replace(/\s+/g, "");
    });
  const inSheet = page.locator(".overscroll-contain > a");
  const same = async () => {
    await page.getByRole("button", { name: "Expand map" }).click();
    await expect(inSheet.first()).toBeVisible();
    const listed = await rows(page).evaluateAll(squash);
    for (const text of await inSheet.evaluateAll(squash)) expect(listed).toContain(text);
    await page.getByRole("button", { name: /Close map/ }).click();
  };
  await same();
  const before = await rows(page).count();
  await page.locator("#dir-filters > summary").click();
  await tick(page, "setting", "Online");
  await expect(rows(page)).not.toHaveCount(before);
  await page.locator("#dir-filters [data-filter-submit]").click();
  await same();
});
