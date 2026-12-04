import { expect, test, type Page } from "@playwright/test";
import { ORG_NAME } from "../../src/lib/org";

import { arrangeFatRegister, removeFatRegister } from "./_fat-register";
import { DIRECTORY, countLine, lineText, names, open, search } from "./_fat";

// Find a Therapist's place pages: docs/find-a-therapist-spec.md, section 14.
// A place's page is the search for that place at its own address, indexed and
// in the sitemap from 5 listed therapists inside it. Places come from the fake
// geocoder (tests/e2e/_fat-geo.ts), answering from tests/e2e/_fat-places.ts,
// which holds the real answers of tests/e2e/_fat-real-places.json for the
// places the server table checks. The page and the typed search must agree, and
// the page's robots line and its sitemap entry must agree with its count.

test.use({ viewport: { width: 1280, height: 900 } });
test.beforeAll(arrangeFatRegister);
test.afterAll(removeFatRegister);

const robots = (page: Page) => page.locator('meta[name="robots"]');
const canonical = (page: Page) => page.locator('link[rel="canonical"]');
const placeRowsInRail = (page: Page) => page.locator('nav[aria-label="Places"] a');

/** How many therapists the page holds inside its place: the line's first number. */
const holds = async (page: Page) => Number(((await lineText(page)).match(/^(\d+)/) ?? [])[1] ?? NaN);

test("§14 London: the page is the search for London: the same line, the same rows", async ({ page }) => {
  await search(page, "London");
  const typedLine = await lineText(page);
  const typedRows = await names(page);

  await page.goto("/find-a-therapist/in/london");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Existential therapists in London");
  await expect(page).toHaveTitle(`Existential therapists in London · ${ORG_NAME}`);
  expect(await lineText(page)).toBe(typedLine);
  expect(await names(page)).toEqual(typedRows);
  await expect(page.locator('input[name="q"]')).toHaveValue("London");
  await expect(canonical(page)).toHaveAttribute("href", /\/find-a-therapist\/in\/london$/);
});

test("§14 a page with 5 or more is indexed and in the sitemap; one under 5 says noindex and is not", async ({ page, request }) => {
  const counted: Record<string, number> = {};
  for (const slug of ["london", "camden"]) {
    await page.goto(`/find-a-therapist/in/${slug}`);
    counted[slug] = await holds(page);
  }
  // After the visits: a first visit stores the place's boundary, which the list and sitemap count from.
  const sitemap = await (await request.get("/sitemap.xml")).text();
  for (const slug of ["london", "camden"]) {
    await page.goto(`/find-a-therapist/in/${slug}`);
    const n = counted[slug]!;
    expect(Number.isFinite(n), `${slug} has a count line`).toBe(true);
    const inSitemap = sitemap.includes(`/find-a-therapist/in/${slug}<`);
    if (n >= 5) {
      await expect(robots(page)).toHaveCount(0);
      expect(inSitemap, `${slug} (${n}) is in the sitemap`).toBe(true);
    } else {
      await expect(robots(page)).toHaveAttribute("content", /noindex/);
      expect(inSitemap, `${slug} (${n}) is not in the sitemap`).toBe(false);
      await expect(placeRowsInRail(page).filter({ hasText: /^Camden/ })).toHaveCount(0);
    }
  }
});

test("§14 Places: on the list page and on a place page, London current with its link", async ({ page }) => {
  await page.goto("/find-a-therapist/in/london");
  const places = page.locator('nav[aria-label="Places"]').first();
  await expect(places.locator('a[aria-current="page"]')).toHaveText(/London/);
  await page.goto(DIRECTORY);
  await expect(page.locator('nav[aria-label="Places"]').first().locator('a[href="/find-a-therapist/in/london"]')).toBeVisible();
});

test("§14 a tick stays on the page; a typed search goes to the list page", async ({ page }) => {
  await page.goto("/find-a-therapist/in/london");
  await page.locator('#dir-filters input[name="reg"]').first().check({ force: true });
  await page.waitForURL((u) => u.searchParams.has("reg"));
  expect(new URL(page.url()).pathname).toBe("/find-a-therapist/in/london");
  expect(new URL(page.url()).searchParams.get("q")).toBeNull();

  await page.goto("/find-a-therapist/in/london");
  await page.locator('input[name="q"]').fill("Paris");
  await page.locator('input[name="q"]').press("Enter");
  await page.waitForURL((u) => u.pathname === DIRECTORY);
  expect(new URL(page.url()).searchParams.get("q")).toBe("Paris");
});

test("§14 an address that is no page is a 404: England, a county, an unknown word, and a slug the pages reserve", async ({ request }) => {
  for (const slug of ["england", "kent", "nowhere", "online"]) {
    expect((await request.get(`/find-a-therapist/in/${slug}`)).status(), slug).toBe(404);
  }
});

test("§14 Online: the page is ?setting=Online, indexed from 5", async ({ page, request }) => {
  await open(page, "", "&setting=Online&sort=name");
  const typedLine = await lineText(page);
  const typedRows = await names(page);
  await page.goto("/find-a-therapist/online?sort=name");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Existential therapists working online");
  await expect(page).toHaveTitle(`Existential therapists working online · ${ORG_NAME}`);
  expect(await names(page)).toEqual(typedRows);
  expect(await lineText(page)).toBe(typedLine.replace(/ match.*$/, ""));
  const n = await holds(page);
  const sitemap = await (await request.get("/sitemap.xml")).text();
  if (n >= 5) expect(sitemap).toContain("/find-a-therapist/online<");
  else {
    await expect(robots(page)).toHaveAttribute("content", /noindex/);
    expect(sitemap).not.toContain("/find-a-therapist/online<");
  }
  await expect(countLine(page)).toBeVisible();
});

test("§14 a profile ends with the pages that hold it, when they stand", async ({ page }) => {
  await page.goto("/find-a-therapist/in/london");
  await page.goto("/find-a-therapist/fat-anna-knowles");
  const more = page.getByText(/^More therapists in/);
  await expect(more).toContainText("London");
  await expect(more.locator('a[href="/find-a-therapist/in/london"]')).toBeVisible();
});
