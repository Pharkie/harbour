import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { withDb } from "./_db";

// Public pages under axe, at a desktop and a phone width, plus the two things
// axe cannot see: a page that scrolls sideways on a phone, and a sitemap
// address that only redirects.
//
// `region` is off: the site chrome sits outside landmarks on every page, which
// is a layout question of its own, not one of these pages'.

const ARTICLE = "mourning-as-a-mode-of-attention";
// A real-shaped DOI with no break opportunity a browser takes on its own.
const LONG_DOI = "10.1093/oxfordhb/9780198803157.013.0021";

const setDoi = (doi: string | null) =>
  withDb(
    (sql) => sql`update citations set doi = ${doi}
      where position = 1 and article_id = (select id from journal_articles where slug = ${ARTICLE})`,
  );

test.use({ bypassCSP: true });
test.beforeAll(() => setDoi(LONG_DOI));
test.afterAll(() => setDoi(null));

async function axe(page: Page) {
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"])
    .disableRules(["region"])
    .analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

for (const width of [1280, 390]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("membership has no axe violations", async ({ page }) => {
      await page.goto("/membership");
      expect(await axe(page)).toEqual([]);
    });

    test("a journal article has no axe violations and no sideways scroll", async ({ page }) => {
      await page.goto(`/journal/${ARTICLE}`);
      await expect(page.locator(`a[href="https://doi.org/${LONG_DOI}"]`)).toBeVisible();
      expect(await axe(page)).toEqual([]);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, "page wider than the viewport").toBeLessThanOrEqual(0);
    });

    test("find a therapist has no axe violations and every pin has a name", async ({ page }) => {
      await page.goto("/find-a-therapist");
      const pins = page.locator(".leaflet-marker-icon[role=button]");
      await expect(pins.first()).toBeVisible();
      expect(await axe(page)).toEqual([]);
      const unnamed = await pins.evaluateAll((els) => els.filter((e) => !e.getAttribute("aria-label")?.trim()).length);
      expect(unnamed).toBe(0);
    });
  });
}

test("the sitemap's own pages answer without a redirect", async ({ page }) => {
  const xml = await (await page.request.get("/sitemap.xml")).text();
  const paths = [...xml.matchAll(/<loc>[^<]*?:\/\/[^/<]+(\/[^<]*)<\/loc>/g)]
    .map((m) => m[1]!)
    .filter((p) => !/^\/(journal|events|find-a-therapist)\/./.test(p));
  expect(paths).toContain("/membership");
  for (const p of paths) {
    const res = await page.request.get(p, { maxRedirects: 0 });
    expect(res.status(), p).toBe(200);
  }
});
