import { expect, test, type Page } from "@playwright/test";

import { arrangeFatRegister, removeFatRegister } from "./_fat-register";
import { box, countLine, groupCounts, lineText, open, option, optionCount, rows, tick } from "./_fat";

// The filter rail: docs/find-a-therapist-spec.md, section 4, and the rows of
// section 10 that tick it. "A number is the size of the list you'd get by
// ticking it" (4.3): every group but Country narrows, Registered with and
// Member of included, counting the list after adding the tick, so ticking one never
// makes another jump up and no number is bigger than the list. Country means
// either, each number that country's own therapists. A ticked option shows no
// number, only its tick. English is offered like any language (ruled
// 5 Nov).

test.use({ viewport: { width: 1280, height: 900 } });
test.beforeAll(arrangeFatRegister);
test.afterAll(removeFatRegister);

const live = (counts: Record<string, number>) => Object.entries(counts).filter(([, n]) => n > 0);

test("§10.1 Cambridge, then Languages: English like any language; each number is the list ticking it gives; a tick never raises another", async ({ page }) => {
  await open(page, "Cambridge");
  const before = await groupCounts(page, "lang");
  expect(before.English, "English is offered like any language").toBeGreaterThan(0);
  const [first, n] = live(before).sort((a, b) => a[1] - b[1])[0]!;
  await tick(page, "lang", first);
  await expect(rows(page)).toHaveCount(n);
  const after = await groupCounts(page, "lang");
  for (const [lang, count] of Object.entries(after)) {
    if (lang === first) continue;
    expect(count, `${lang} after ticking ${first}: narrowing never goes up`).toBeLessThanOrEqual(before[lang] ?? 0);
  }
});

test("§10.1 London, two languages: Italian, then French, each number the list it gives", async ({ page }) => {
  await open(page, "London");
  const italian = await optionCount(page, "lang", "Italian");
  const frenchBefore = await optionCount(page, "lang", "French");
  await tick(page, "lang", "Italian");
  await expect(rows(page)).toHaveCount(italian);
  const frenchAfter = await optionCount(page, "lang", "French");
  expect(frenchAfter, "French now counts those who speak both").toBeLessThanOrEqual(frenchBefore);
  if (frenchAfter === 0) {
    // 4.3: in the group just ticked, an option that falls to 0 stays in place,
    // greyed and not tickable. (On the seed nobody in London speaks both.)
    await expect(option(page, "lang", "French")).toBeDisabled();
    // It is not in the address: a reload drops it.
    await page.reload();
    await expect(option(page, "lang", "French")).toHaveCount(0);
    return;
  }
  await tick(page, "lang", "French");
  await expect(rows(page)).toHaveCount(frenchAfter);
});

test("§4.3 unticking after a reload restores the full language group", async ({ page }) => {
  await open(page, "Cambridge");
  const before = await groupCounts(page, "lang");
  const [lang] = live(before).sort((a, b) => a[1] - b[1])[0]!;
  await tick(page, "lang", lang);
  await page.reload();
  expect(Object.keys(await groupCounts(page, "lang")).length).toBeLessThan(Object.keys(before).length);
  await option(page, "lang", lang).uncheck();
  await page.waitForURL((url) => !url.searchParams.has("lang"));
  expect(await groupCounts(page, "lang")).toEqual(before);
});

test("§4.3 Cambridge, one language leaving the rest at 0: they stay greyed where they were, 3 shown and the rest under More (N)", async ({ page }) => {
  await open(page, "Cambridge");
  const group = page.locator("#dir-filters fieldset").filter({ has: page.locator('input[name="lang"]') }).first();
  const shape = () =>
    group.evaluate((fs) => ({
      shown: Array.from(fs.querySelectorAll('label:has(input[name="lang"])')).filter((l) => !l.closest("details.facet-more")).map((l) => l.querySelector("input")!.value),
      more: fs.querySelector("details.facet-more > summary")?.textContent?.trim() ?? null,
      order: Array.from(fs.querySelectorAll<HTMLInputElement>('input[name="lang"]')).map((el) => el.value),
    }));
  const before = await shape();
  expect(before.shown, "3 shown (4.1)").toHaveLength(3);
  expect(before.more, "the rest behind More (N)").toMatch(/^More \(\d+\)$/);
  // The language spoken by the fewest, whose tick leaves most of the others at 0.
  const [lang] = live(await groupCounts(page, "lang")).sort((a, b) => a[1] - b[1])[0]!;
  await tick(page, "lang", lang);
  const after = await shape();
  expect(after.order, "every option in place, none moved").toEqual(before.order);
  expect(after.shown, "the same 3 shown").toEqual(before.shown);
  expect(after.more, "More (N) unchanged").toBe(before.more);
  const greyed = page.locator('#dir-filters label[data-greyed] input[name="lang"]');
  expect(await greyed.count(), "some languages fell to 0").toBeGreaterThan(0);
  for (const box of await greyed.all()) await expect(box).toBeDisabled();
  // Closed, the group shows its 3 rows and More, never a column of zeros.
  await group.locator("details.facet-more").evaluate((d) => ((d as HTMLDetailsElement).open = false));
  await expect(group.locator('label:has(input[name="lang"]):visible')).toHaveCount(3);
  await expect(group.locator("details.facet-more > summary")).toBeVisible();
});

/** The list's size, from the count line ("40 therapists in London"). */
const listed = async (page: Page) => Number((await lineText(page)).match(/^(\d+) therapists?\b/)?.[1] ?? NaN);

/** Every number the rail shows, in every group. */
const railNumbers = (page: Page) =>
  page.locator("#dir-filters label").evaluateAll((labels) =>
    labels.flatMap((l) => {
      const n = l.querySelector(".mono")?.textContent?.trim();
      return n ? [{ option: l.querySelector("input")?.value ?? "", n: Number(n) }] : [];
    }),
  );

/** Tick `value`, then: the list is the number it showed, the tick shows no
 *  number, no number anywhere is bigger than the list, and in this group an
 *  option fallen to 0 stays greyed. Returns `other`'s number after the tick. */
async function tickNarrows(page: Page, group: string, value: string, other: string): Promise<number> {
  const shown = await optionCount(page, group, value);
  await tick(page, group, value);
  await expect.poll(() => listed(page), `ticking ${value} lists the ${shown} it showed`).toBe(shown);
  await expect(option(page, group, value).locator("xpath=ancestor::label").locator(".mono"), `${value}, ticked, shows no number`).toHaveCount(0);
  for (const { option: o, n } of await railNumbers(page)) expect(n, `${o} after ticking ${value}: never more than the list`).toBeLessThanOrEqual(shown);
  const after = await optionCount(page, group, other);
  if (after === 0) await expect(option(page, group, other), `${other} at 0 stays greyed in place`).toBeDisabled();
  return after;
}

test("§4.2 No search, two registers: UKCP, then BACP counts those on both, fewer than BACP alone", async ({ page }) => {
  await page.goto("/find-a-therapist");
  const bacpBefore = await optionCount(page, "reg", "BACP");
  expect(bacpBefore, "the register lists BACP members").toBeGreaterThan(0);
  const bacpAfter = await tickNarrows(page, "reg", "UKCP", "BACP");
  // The seed puts some UKCP members on BACP too (seedRegisters).
  expect(bacpAfter, "BACP counts those who hold UKCP and BACP").toBeGreaterThan(0);
  expect(bacpAfter).toBeLessThan(bacpBefore);
  expect(new URL(page.url()).searchParams.getAll("reg")).toEqual(["UKCP"]);
});

test("§4.2 No search, two countries: either; each country shows its own number, never added up; ticks show none", async ({ page }) => {
  await page.goto("/find-a-therapist");
  const before = await groupCounts(page, "country");
  const [first, second, third] = Object.entries(before).sort((a, b) => b[1] - a[1]).map(([c]) => c);
  await tick(page, "country", first!);
  await expect.poll(() => listed(page)).toBe(before[first!]);
  await expect(option(page, "country", first!).locator("xpath=ancestor::label").locator(".mono"), `${first}, ticked, shows no number`).toHaveCount(0);
  expect(await optionCount(page, "country", second!), `${second} shows its own therapists`).toBe(before[second!]);
  await tick(page, "country", second!);
  await expect.poll(() => listed(page), `${first} or ${second}`).toBe(before[first!]! + before[second!]!);
  await expect(option(page, "country", second!).locator("xpath=ancestor::label").locator(".mono"), `${second}, ticked, shows no number`).toHaveCount(0);
  if (third) expect(await optionCount(page, "country", third), `${third} still its own`).toBe(before[third]);
});

test("§4.3 Cambridge, English then Italian: neither tick shows a number, the line gives the list", async ({ page }) => {
  await open(page, "Cambridge");
  await tickNarrows(page, "lang", "English", "Italian");
  const italian = await optionCount(page, "lang", "Italian");
  test.skip(!(italian > 0), "nobody in Cambridge speaks Italian on this seed");
  await tickNarrows(page, "lang", "Italian", "English");
  await expect(option(page, "lang", "English").locator("xpath=ancestor::label").locator(".mono")).toHaveCount(0);
});

test("§10.2 No search, tick UKCP: N therapists, the number it showed", async ({ page }) => {
  await page.goto("/find-a-therapist");
  const ukcp = await optionCount(page, "reg", "UKCP");
  await tick(page, "reg", "UKCP");
  await expect(countLine(page)).toHaveText(`${ukcp} therapists`);
});

test("§10.2 New York: Languages leaves the rail when every option is at 0 and nothing is ticked", async ({ page }) => {
  // The rule (4.1) pinned where it holds on the seed. Every other group there
  // is left one option or none, so there is no rail.
  await open(page, "New York");
  await expect(page.locator('#dir-filters input[name="lang"]')).toHaveCount(0);
  await expect(page.locator("details[data-filter-sheet]")).toBeHidden();
});

/** Each group the rail draws: its options, and whether one is ticked. */
const railGroups = (page: Page) =>
  page.locator("#dir-filters fieldset").evaluateAll((sets) =>
    sets.map((fs) => ({
      legend: fs.querySelector("legend")?.textContent?.trim() ?? "",
      options: fs.querySelectorAll(":scope > div > label input, :scope > div > details input").length,
      ticked: fs.querySelector("input:checked") != null,
    })),
  );

test("§4.1 London: no Country group, United Kingdom being its only option", async ({ page }) => {
  await open(page, "London");
  await expect(page.locator('#dir-filters input[name="reg"]').first()).toBeAttached();
  await expect(page.locator('#dir-filters input[name="country"]')).toHaveCount(0);
  for (const g of await railGroups(page)) expect(g.options, `${g.legend} offers a choice`).toBeGreaterThanOrEqual(2);
});

test("§4.1 sex: every group is left one option, so there is no rail and no Filters on a phone", async ({ page }) => {
  await open(page, "sex");
  await expect(countLine(page)).toHaveText("3 therapists match “sex”");
  await expect(page.locator("#dir-filters fieldset")).toHaveCount(0);
  await expect(page.locator("details[data-filter-sheet]")).toBeHidden();
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.locator("details[data-filter-sheet] > summary")).toBeHidden();
});

test("§10.2 Tick BACP, then search Lisbon: the tick is kept, and the line says the filters emptied it", async ({ page }) => {
  await page.goto("/find-a-therapist");
  await tick(page, "reg", "BACP");
  const box = page.locator('input[name="q"]');
  await box.fill("Lisbon");
  await Promise.all([page.waitForURL(/[?&]q=Lisbon/), box.press("Enter")]);
  expect(new URL(page.url()).searchParams.getAll("reg")).toEqual(["BACP"]);
  await expect(countLine(page)).toHaveText(/^None of the 2 therapists within \d+ miles of Lisbon match these filters$/);
  await expect(page.getByRole("link", { name: "Clear all filters" }).first()).toBeVisible();
  await expect(option(page, "reg", "BACP")).toBeChecked();
});

test("§4.3 an option nobody in the list holds is not shown; a group with one option shows while it holds the tick, so it can be unticked", async ({ page }) => {
  await open(page, "Vilnius");
  // UKCP alone is no choice: no Registered with group (Languages, English and
  // Lithuanian, stays).
  await expect(page.locator('#dir-filters input[name="reg"]')).toHaveCount(0);
  await expect(page.locator('#dir-filters input[name="lang"][value="Lithuanian"]')).toBeAttached();
  await open(page, "Vilnius", "&reg=UKCP");
  expect(Object.keys(await groupCounts(page, "reg"))).toEqual(["UKCP"]);
  await expect(option(page, "reg", "UKCP")).toBeChecked();
  await expect(option(page, "reg", "UKCP")).toBeVisible();
  await option(page, "reg", "UKCP").uncheck();
  await page.waitForURL((u) => !u.searchParams.has("reg"));
  await expect(page.locator('#dir-filters input[name="reg"]')).toHaveCount(0);
});

test("§2.6 ticks leaving fewer than 5 rows offer Search within the next step, a page load", async ({ page }) => {
  await open(page, "N5 2TX");
  const reach = Math.max(...(await rows(page).allInnerTexts()).map((t) => Number(t.match(/([\d.]+) mi/)?.[1] ?? 0)));
  const langs = live(await groupCounts(page, "lang")).filter(([, n]) => n > 0 && n < 5);
  expect(langs.length, "some language near N5 2TX is spoken by fewer than 5").toBeGreaterThan(0);
  let offered = false;
  for (const [lang] of langs) {
    await open(page, "N5 2TX");
    await tick(page, "lang", lang);
    const widen = page.getByRole("link", { name: /^Search within \d+ miles$/ });
    if ((await widen.count()) === 0) continue;
    offered = true;
    const miles = Number((await widen.innerText()).match(/\d+/)![0]);
    expect([1, 2, 5, 10, 25, 50]).toContain(miles);
    expect(miles, "the first step above the current reach").toBeGreaterThan(reach);
    const shownBefore = await rows(page).count();
    await Promise.all([page.waitForURL(/./), widen.click()]);
    expect(await rows(page).count(), "only when it finds more").toBeGreaterThan(shownBefore);
    break;
  }
  expect(offered, "a widen link under a short list").toBe(true);
  expect(await lineText(page)).not.toBe("");
});

/** The therapists on screen, each their profile's folded text (languages and the rest). */
const rowTexts = async (page: Page) => {
  const hrefs = await rows(page).evaluateAll((els) => els.map((el) => el.getAttribute("href")!));
  return Promise.all(hrefs.map(async (href) => (/<main[\s\S]*<\/main>/.exec(await (await page.request.get(href)).text())?.[0] ?? "").toLowerCase()));
};

/** 4.3: every unticked language the rail offers is held by someone on screen, its number no bigger than the list. */
async function languagesHeldOnScreen(page: Page): Promise<void> {
  const texts = await rowTexts(page);
  const counts = await groupCounts(page, "lang");
  for (const [lang, n] of Object.entries(counts)) {
    if (await option(page, "lang", lang).isChecked()) continue;
    expect(texts.some((t) => t.includes(lang.toLowerCase())), `${lang} is held by someone on screen`).toBe(true);
    expect(n, `${lang}'s number is no bigger than the list`).toBeLessThanOrEqual(texts.length);
  }
}

test("§4.3 a handful of therapists: Languages offers only what the list on screen holds", async ({ page }) => {
  await open(page, "Vilnius");
  expect(await rows(page).count(), "a handful").toBeLessThan(10);
  await languagesHeldOnScreen(page);
  // Narrowed by a tick, then reloaded (no greyed options left over from the tick).
  await open(page, "Cambridge");
  const [lang] = live(await groupCounts(page, "lang")).sort((a, b) => a[1] - b[1])[0]!;
  await tick(page, "lang", lang);
  await page.reload();
  await expect(countLine(page)).not.toBeEmpty();
  expect(await rows(page).count(), "a handful").toBeLessThan(10);
  await languagesHeldOnScreen(page);
});

// §8: a newly typed search drops the old widened distance. Without
// JavaScript the form carries the radius as hidden fields; a new place must
// not inherit it.
test.describe("with JavaScript off", () => {
  test.use({ javaScriptEnabled: false });

  test("§8 a chosen Search within is dropped when a new place is typed", async ({ page }) => {
    await open(page, "Brighton");
    const fresh = await lineText(page);
    await open(page, "Cambridge", "&radius=50&radiusFor=Cambridge");
    await expect(page.locator('#dir-form input[type="hidden"][name="radius"]'), "the chosen distance rides the form").toHaveValue("50");
    await box(page).fill("Brighton");
    await Promise.all([page.waitForURL(/[?&]q=Brighton/), box(page).press("Enter")]);
    await expect(countLine(page)).toHaveText(fresh);
    await expect(countLine(page)).not.toHaveText(/50 miles/);
    await expect(page.locator('#dir-form input[name="radius"]')).toHaveCount(0);
  });
});
