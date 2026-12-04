import { expect, test, type Page } from "@playwright/test";

// Find a therapist's ticks, applied in place. What a search
// is taken to mean, its line and its reach are docs/find-a-therapist-spec.md's,
// pinned in tests/e2e/find-a-therapist-*.spec.ts.

test.use({ viewport: { width: 1280, height: 900 } });

const count = (page: Page) => page.locator("#dir-count");
const rows = (page: Page) => page.locator("a[data-row]");
const firstNumber = async (page: Page) => Number(((await count(page).textContent()) ?? "").match(/^\d+/)?.[0] ?? "NaN");
async function search(page: Page, q: string) {
  await page.goto("/find-a-therapist");
  const box = page.locator('input[name="q"]');
  await box.fill(q);
  await box.press("Enter");
  await page.waitForURL(/[?&]q=/);
}

// A tick applies at once, in place: no reload, the URL
// pushed so Back undoes it, mouse and keyboard alike.
test.describe("ticks apply in place", () => {
  const sameDocument = async (page: Page) => {
    await page.evaluate(() => ((window as unknown as { __stay: number }).__stay = 1));
    return async () => expect(await page.evaluate(() => (window as unknown as { __stay?: number }).__stay)).toBe(1);
  };

  test("a keyboard tick applies, shows what its number said, and Back undoes it", async ({ page }) => {
    await page.goto("/find-a-therapist?q=N5");
    await expect(page.getByLabel("Map of members")).toHaveAttribute("data-pins", /^[1-9]/);
    const stayed = await sameDocument(page);
    const before = await count(page).textContent();
    // The rail has no button: there is nothing to apply.
    await expect(page.locator("#dir-filters [data-filter-submit]")).toBeHidden();

    const option = page.locator('#dir-filters input[name="reg"]').first();
    const shown = Number(((await option.locator("xpath=ancestor::label").innerText()).match(/(\d+)\s*$/) ?? [])[1]);
    await option.focus();
    await page.keyboard.press("Space");
    await page.waitForURL(/[?&]reg=/);
    await expect(count(page)).toHaveText(new RegExp(`^${shown} therapists? near N5$`));
    await expect(rows(page)).toHaveCount(shown);
    // Focus stays on the box that was ticked.
    await expect(page.locator('#dir-filters input[name="reg"]:checked')).toBeFocused();
    await stayed();

    await page.goBack();
    await expect(count(page)).toHaveText(before!);
    await expect(page.locator('#dir-filters input[name="reg"]:checked')).toHaveCount(0);
    await stayed();
  });

  test("the box's ✕ after a tick clears the search and keeps the tick", async ({ page }) => {
    await page.goto("/find-a-therapist?q=N5");
    await expect(page.getByLabel("Map of members")).toHaveAttribute("data-pins", /^[1-9]/);
    await page.locator('#dir-filters input[name="reg"]').first().check();
    await page.waitForURL(/[?&]reg=/);
    // No empty field rides in the address.
    expect(page.url()).not.toMatch(/[?&][a-z]+=(&|$)/);
    const ticked = new URL(page.url()).searchParams.getAll("reg");
    const clear = page.getByRole("link", { name: "Clear search" });
    // The link itself, for a new tab or a copied address, not just the click.
    expect(new URL((await clear.getAttribute("href"))!, page.url()).searchParams.getAll("reg")).toEqual(ticked);
    await clear.click();
    await page.waitForURL((u) => !u.searchParams.has("q"));
    expect(new URL(page.url()).searchParams.getAll("reg")).toEqual(ticked);
    await expect(page.locator('#dir-filters input[name="reg"]:checked')).toHaveCount(ticked.length);
  });

  test("a search typed into the box carries no empty field", async ({ page }) => {
    await search(page, "N5");
    expect(page.url()).not.toMatch(/[?&][a-z]+=(&|$)/);
  });

  test("a zoom click on a scrolled page leaves the page where it was", async ({ page }) => {
    await page.goto("/find-a-therapist?q=N5");
    await expect(page.getByLabel("Map of members")).toHaveAttribute("data-pins", /^[1-9]/);
    await page.evaluate(() => window.scrollTo(0, 150));
    await page.locator(".leaflet-control-zoom-in").click();
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => window.scrollY)).toBe(150);
  });

  test("the search origin is a pin named after the search", async ({ page }) => {
    await page.goto("/find-a-therapist?q=n5");
    await expect(page.locator(".leaflet-marker-icon", { hasText: "N5" })).toHaveCount(1);
  });

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test("the sheet stays open through two ticks, and its button's number is the list", async ({ page }) => {
      await page.goto("/find-a-therapist?q=N5");
      const sheet = page.locator("details[data-filter-sheet]");
      await sheet.locator("> summary").click();
      await page.locator('#dir-filters input[name="reg"]').first().check();
      await page.waitForURL(/[?&]reg=/);
      await page.locator('#dir-filters input[name="setting"]').first().check();
      await page.waitForURL(/[?&]setting=/);
      await expect(sheet).toHaveAttribute("open", "");

      const button = page.locator("#dir-filters [data-filter-submit]");
      const said = Number(((await button.innerText()).match(/^Show (\d+) therapists?$/) ?? [])[1]);
      expect(said).toBeGreaterThan(0);
      await button.click();
      await expect(sheet).not.toHaveAttribute("open", "");
      await expect(count(page)).toHaveText(new RegExp(`^${said} therapists? near N5$`));
      expect(await firstNumber(page)).toBe(said);
    });
  });
});
