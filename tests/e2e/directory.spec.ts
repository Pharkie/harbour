import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// Find a therapist: a visitor searches by place, narrows by a facet, and opens a
// profile to enquire. The matching rules are pinned in
// tests/unit/directory.service.test.ts; these prove the page uses them.

test("typing a place name in the directory box finds people near it", async ({ page }) => {
  await page.goto("/find-a-therapist");
  const box = page.locator('input[name="q"]');
  await box.waitFor();

  // No row contains this place; the server geocodes it. Enter submits.
  await box.fill("Hammersmith");
  await box.press("Enter");
  await page.waitForURL(/[?&]q=Hammersmith/i, { timeout: 15000 });

  await expect(page.locator("#dir-count")).toHaveText(/^\d+ therapists (near|in) Hammersmith/);
  await expect(page.locator("a[data-row]").first()).toBeVisible();
});

test("a postcode in the main search box ranks by distance, not a text match", async ({ page }) => {
  await page.goto("/find-a-therapist?q=N5");
  await expect(page.locator("#dir-count")).toHaveText(/^\d+ therapists near N5/);
  await expect(page.getByLabel("Sort results")).toHaveCount(0);
});

test("ticking a facet filters the directory and updates the URL", async ({ page }) => {
  await page.goto("/find-a-therapist");
  await expect(page.getByRole("heading", { name: "Find an existential therapist" })).toBeVisible();

  // The form auto-submits on a pointer change.
  await page.locator('input[name="country"][value="United Kingdom"]').first().check();
  await page.waitForURL(/[?&]country=United\+Kingdom/);
  await expect(page.getByRole("link", { name: "Clear all filters" })).toBeVisible();
});

// Access is a dependent group under Setting's "In person" (docs/facets.md, rule
// 8). With scripting off it must still appear the moment In person is ticked
// (CSS, not script), filter beside it, and lose its tick when In person goes.
// At phone width, where the rail is the "Filters" sheet a tap opens without JS.
test.describe("with JavaScript off", () => {
  test.use({ javaScriptEnabled: false, viewport: { width: 375, height: 812 } });

  test("Access appears under In person once it is ticked, and its ticks go when In person does", async ({ page }) => {
    await page.goto("/find-a-therapist");
    const openSheet = () => page.locator("details[data-filter-sheet] > summary").click();
    const inPerson = page.locator('input[name="setting"][value="In person"]');
    const access = page.getByRole("group", { name: "Access", exact: true });
    const submit = page.getByRole("button", { name: /^Show \d+ therapists?$/ });

    await openSheet();
    await expect(inPerson).toBeVisible();
    await expect(access).toBeHidden();
    await inPerson.check();
    await expect(access).toBeVisible();

    const feature = access.getByRole("checkbox").first();
    const value = (await feature.getAttribute("value")) ?? "";
    await feature.check();
    await submit.click();
    await expect(page).toHaveURL(/[?&]setting=In\+person/);

    await openSheet();
    const ticked = page.locator(`input[name="access"][value="${value}"]`);
    await expect(access).toBeVisible();
    await expect(ticked).toBeChecked();
    // The sheet's own; the chips above the results carry another (spec 7).
    await expect(page.locator("#dir-filters").getByRole("link", { name: "Clear all filters" })).toBeVisible();

    // The box under the hidden group still posts; the server drops it.
    await inPerson.uncheck();
    await expect(access).toBeHidden();
    await submit.click();
    await expect(page).not.toHaveURL(/[?&]setting=In\+person/);
    await expect(page).toHaveURL(/[?&]access=/);
    await expect(ticked).not.toBeChecked();
    await expect(page.getByRole("link", { name: "Clear all filters" })).toHaveCount(0);
  });
});

// One page load for what the resting page has to be: rows in the server's HTML
// and a PAINTED map beside them (the map is a client:only island, so the rows
// must be in the HTML or the page is empty to a crawler; a MapLibre worker
// missing from the build leaves a grey canvas and logs nothing, docs/
// conventions.md, "A web worker's URL"); each row announced with what it shows;
// and a row that opens a profile by its name slug.
test("the directory is one view of announced rows and a painted map, and a row opens its profile by name slug", async ({ page }) => {
  await page.goto("/find-a-therapist");

  await test.step("rows in the HTML, a painted map beside them", async () => {
    await expect(page.getByLabel("Map of members")).toBeVisible();
    await page.waitForFunction(() => document.querySelectorAll(".leaflet-marker-icon").length > 0);
    await expect(page.locator('.leaflet-container[data-basemap="painted"]')).toBeAttached();
    const surface = await page
      .locator("canvas.maplibregl-canvas")
      .evaluate((el) => ({ w: (el as HTMLCanvasElement).width, h: (el as HTMLCanvasElement).height }));
    expect(surface.w).toBeGreaterThan(0);
    expect(surface.h).toBeGreaterThan(0);

    const html = await (await page.request.get("/find-a-therapist")).text();
    expect(html).toMatch(/href="\/find-a-therapist\/[a-z0-9-]+"/);
    expect((html.match(/data-row/g) ?? []).length).toBeGreaterThan(5);
  });

  // A row's own text is its accessible name, so a screen reader hears what a
  // sighted reader scans down the list (accreditation, distance, town, fee),
  // not the name alone.
  await test.step("a row is announced with what it shows", async () => {
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // The row's text lines are `span.block`s: the name, then its details line
    // (accreditation and distance), then the town. A row whose details line has
    // something in it is the one that proves the name runs on into the details.
    const row = page.locator("a[data-row]").filter({ has: page.locator("span.block:nth-child(2)", { hasText: /\S/ }) }).first();
    // The first text line is the name; the avatar's initials before it are
    // aria-hidden, so the accessible name starts with the name itself.
    const name = (await row.locator("span.block").first().innerText()).trim();
    const shown = (await row.locator("span.block").nth(1).innerText()).replace(/\s+/g, " ").trim();
    await expect(row).not.toHaveAttribute("aria-label");
    await expect(row).toHaveAccessibleName(new RegExp(`^${esc(name)}\\s+${esc(shown)}`, "i"));
  });

  await test.step("a row opens a public profile by name slug", async () => {
    await page.locator("a[data-row]").first().click();
    // A readable name slug, not a UUID.
    await expect(page).toHaveURL(/\/find-a-therapist\/[a-z0-9-]+$/);
    await expect(page).not.toHaveURL(/\/find-a-therapist\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.locator("summary", { hasText: /enquire about availability/i })).toBeVisible();
  });
});

// ── A practice location reaches the profile by district only ─────────────────
//
// The outward code ("SW4") covers a few thousand addresses; the inward code
// ("7AA") narrows to about fifteen. The full postcode must not reach the page
// at all, including its data attributes and the JSON-LD block.

const POSTCODE = "SW4 7AA";
const OUTWARD = "SW4";
const INWARD = "7AA";
const TOWN = "Clapham";
const LABEL = "Clapham consulting room";

const practiceEntries = (page: Page) => page.locator("h2:text-is('Practice locations') + ul > li");

/**
 * A member with a slug and a postcode whose public profile is up.
 *
 * 🛑 THE PROFILE IS ASKED, not inferred from the opt-in. A former member who
 * left the switch on, or one on a tier with no listing, has all three fields
 * and a 404 for a profile, and `/api/members` promises no order that would put
 * a listed member first.
 */
async function listedMember(page: Page): Promise<{ id: string; slug: string }> {
  const members = (await (await page.request.get("/api/members")).json()).members as { id: string }[];
  for (const m of members) {
    const { member } = (await (await page.request.get(`/api/members/${m.id}`)).json()) as {
      member?: { directoryOptIn?: boolean; slug?: string; postcode?: string };
    };
    if (!(member?.directoryOptIn && member.slug && member.postcode)) continue;
    if ((await page.request.get(`/find-a-therapist/${member.slug}`)).status() === 200) return { id: m.id, slug: member.slug };
  }
  throw new Error("the seed should have a listed member with a slug and a postcode");
}

test("a practice location shows town and district, and the full postcode reaches nothing", async ({ page, baseURL }) => {
  await loginAsAdmin(page);
  const target = await listedMember(page);
  const headers = { origin: baseURL ?? "" };

  await page.goto(`/find-a-therapist/${target.slug}`);
  const before = await practiceEntries(page).count();

  const added = await page.request.post(`/api/members/${target.id}/work-locations`, {
    data: { label: LABEL, town: TOWN, postcode: POSTCODE },
    headers,
  });
  expect(added.ok()).toBeTruthy();
  const { id: locationId } = (await added.json()) as { id: string };

  try {
    await page.goto(`/find-a-therapist/${target.slug}`);
    await expect(practiceEntries(page)).toHaveCount(before + 1);
    await expect(page.getByText(LABEL)).toBeVisible();
    // On the new entry: the member's own home may be in the same district.
    await expect(practiceEntries(page).filter({ hasText: LABEL }).getByText(OUTWARD, { exact: true })).toBeVisible();

    // The SOURCE, not just what's visible.
    const html = await page.content();
    expect(html, "the full postcode must not be anywhere in the page").not.toContain(POSTCODE);
    expect(html, "nor unspaced").not.toContain(POSTCODE.replace(" ", ""));
    expect(html.includes(INWARD), "the inward code must not appear at all").toBe(false);
  } finally {
    const gone = await page.request.delete(`/api/members/${target.id}/work-locations/${locationId}`, { headers });
    expect(gone.ok(), `cleanup: removing the practice location failed: ${gone.status()}`).toBe(true);
  }
});
