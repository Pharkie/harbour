import { expect, test } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// The People map searches by place (design H, 3 Nov): a postcode nobody's
// details match moves the map there and lists the members in view nearest
// first, with distances. A place is a filter, so the list shows the same
// people, and it is in the URL, so a reload keeps it.
//
// SW1A 1AA: a full postcode no seeded member has, geocoded from the seeded
// cache (src/db/seed-geocode-cache.ts), never from postcodes.io.
// Other specs save it as the admin's postcode for a while (`ensureListed` in
// _auth.ts, account-profile-no-silent-loss.spec.ts) and put the seed's back
// after. Run alongside, the text finds that member and the place is OFFERED
// beside them, not taken: either way the spec takes the place.

test.beforeEach(async ({ page }) => loginAsAdmin(page));

test("a postcode on the People map moves the map there and lists members nearest first", async ({ page }) => {
  await page.goto("/admin");
  await expect(page.locator("[data-row]").first(), "the People rows loaded").toBeVisible();
  await page.getByRole("tab", { name: "Map" }).click();
  await expect(page).toHaveURL(/[?&]view=map/);
  await expect(page.locator(".leaflet-container").first()).toBeVisible();

  await page.getByRole("searchbox", { name: "Filter the map", exact: true }).fill("SW1A 1AA");
  const line = page.getByText(/^\d+ (people|person) near SW1A 1AA$/);
  const offer = page.getByRole("button", { name: "Search near SW1A 1AA instead", exact: true });
  await expect(line.or(offer)).toBeVisible();
  if (await offer.isVisible()) await offer.click();
  await expect(line).toBeVisible();
  const n = Number((await line.innerText()).match(/^\d+/)![0]);
  expect(n).toBeGreaterThan(0);
  // The heading answers the search too.
  await expect(page.getByRole("heading", { level: 1 })).toContainText(new RegExp(`^${n} (people|person)`));

  // The rows the list has drawn (it is windowed), in order: every one has a
  // distance, nearest first.
  const miles = async () =>
    (await page.locator("[data-index]").evaluateAll((els) =>
      els
        .sort((a, b) => Number(a.getAttribute("data-index")) - Number(b.getAttribute("data-index")))
        .map((el) => el.textContent?.match(/· ([\d.]+) mi/)?.[1] ?? null),
    )) as (string | null)[];
  await expect.poll(async () => (await miles()).length).toBeGreaterThan(0);
  const d = (await miles()).map(Number);
  expect(d.every((x) => Number.isFinite(x))).toBe(true);
  expect(d).toEqual([...d].sort((a, b) => a - b));
  expect(d[0]!).toBeLessThan(10);

  // A place is a filter: the list gives the same people.
  await page.getByRole("tab", { name: "List" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(new RegExp(`^${n} (people|person)`));
  await expect(line).toBeVisible();

  // Reload keeps the place, and Map keeps it too.
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(new RegExp(`^${n} (people|person)`));
  await page.getByRole("tab", { name: "Map" }).click();
  await expect(line).toBeVisible();
  await expect(page.getByRole("tab", { name: "Map", selected: true })).toBeVisible();
});

test("map search never opens a hidden People row and the view tabs share one tab stop", async ({ page }) => {
  await page.goto("/admin");
  await expect(page.locator("[data-row]").first()).toBeVisible();
  const list = page.getByRole("tab", { name: "List", exact: true });
  const map = page.getByRole("tab", { name: "Map", exact: true });
  await expect(map).toHaveAttribute("tabindex", "-1");
  await list.press("ArrowRight");
  await expect(map).toBeFocused();
  await expect(list).toHaveAttribute("tabindex", "-1");
  const search = page.getByRole("searchbox", { name: "Filter the map", exact: true });
  await search.press("ArrowDown");
  await search.press("Enter");
  await search.fill("London");
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await map.press("Home");
  await expect(list).toBeFocused();
  await expect(page.locator("[data-row]").first()).toBeVisible();
});
