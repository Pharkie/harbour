import { expect, type APIRequestContext, type Page } from "@playwright/test";

import { FAT_GEO_CONTROL_PATH, fatGeoUrl } from "./_fat-geo-url";
import { checkNoMiles, checkPlaceLine, type Expect, type PlaceLine, type Row } from "./_fat-line";
import type { GeocoderMode, PostcodesMode } from "./_fat-places";

export type { LineForm, PlaceLine, Row } from "./_fat-line";

/**
 * What every Find a Therapist spec reads off the page, and the one checker of
 * the count line's arithmetic (docs/find-a-therapist-spec.md, 1.4 and 2.3).
 *
 * `readPlaceLine` reads the line and the rows off the page and hands them to
 * `_fat-line.ts`, the one checker of the line's arithmetic, which the server
 * table (tests/integration/find-a-therapist-search-table.integration.test.ts)
 * shares.
 */

export const DIRECTORY = "/find-a-therapist";

export const countLine = (page: Page) => page.locator("#dir-count");
export const rows = (page: Page) => page.locator("a[data-row]");
export const box = (page: Page) => page.locator('input[name="q"]');


/** Every row the page lists, in order. */
export async function readRows(page: Page): Promise<Row[]> {
  return rows(page).evaluateAll((els) =>
    els.map((el) => {
      const spans = Array.from(el.querySelectorAll(":scope > span > span.block")).map((s) => (s.textContent ?? "").trim());
      const detail = spans[1] ?? "";
      const m = detail.match(/([\d.]+)\s*mi\b/);
      return { name: spans[0] ?? "", detail, town: spans[2] ?? "", miles: m ? Number(m[1]) : null };
    }),
  );
}

export const names = async (page: Page) => (await readRows(page)).map((r) => r.name);

/** Type a search into the box and press Enter, as a visitor does. */
export async function search(page: Page, q: string, from = DIRECTORY): Promise<void> {
  if (!page.url().includes(from)) await page.goto(from);
  await box(page).fill(q);
  await Promise.all([page.waitForURL((u) => u.searchParams.has("q") || u.searchParams.has("lat")), box(page).press("Enter")]);
  await expect(countLine(page)).not.toBeEmpty();
}

/** Open a search by its address. */
export async function open(page: Page, q: string, extra = ""): Promise<void> {
  await page.goto(`${DIRECTORY}?q=${encodeURIComponent(q)}${extra}`);
  await expect(countLine(page)).not.toBeEmpty();
}

/** The count line's text, whitespace collapsed. */
export async function lineText(page: Page): Promise<string> {
  return ((await countLine(page).innerText()) ?? "").replace(/\s+/g, " ").trim();
}

/** The map opens fitted to the results: every pin is in view (spec 5.3). */
export async function expectMapFitted(page: Page): Promise<void> {
  const map = page.getByLabel("Map of members");
  await expect(map).toHaveAttribute("data-pins", /^[1-9]\d*$/);
  const pins = await map.getAttribute("data-pins");
  await expect(map).toHaveAttribute("data-pins-in-view", pins!);
}

/** A label the map's search pin carries, or none. */
export const searchPin = (page: Page, label: string) => page.locator(".leaflet-marker-icon", { hasText: label });

/**
 * Parse the count line for a place or point search named `name`, and check
 * its numbers against the rows the page lists (`checkPlaceLine`, shared with
 * the server table). Fails on a line in none of the spec's forms.
 */
export async function readPlaceLine(page: Page, name: string): Promise<PlaceLine> {
  return checkPlaceLine(expect as unknown as Expect, await lineText(page), await readRows(page), name);
}

/** A county, nation or country's rows show their town and no miles (spec 1.4). */
export const expectNoMiles = (line: PlaceLine): void => checkNoMiles(expect as unknown as Expect, line);

// ── The fake geocoder (tests/e2e/_fat-geo.ts) ─────────────────────────────────

type GeoState = { nominatim: GeocoderMode; postcodes: PostcodesMode; calls: { at: string; q: string; world: boolean }[] };

export async function setGeo(request: APIRequestContext, state: { nominatim?: GeocoderMode; postcodes?: PostcodesMode; clearCalls?: boolean }): Promise<GeoState> {
  const res = await request.post(`${fatGeoUrl()}${FAT_GEO_CONTROL_PATH}`, { data: state });
  expect(res.status(), "the fake geocoder answered its control path").toBe(200);
  return (await res.json()) as GeoState;
}

export async function geoState(request: APIRequestContext): Promise<GeoState> {
  const res = await request.get(`${fatGeoUrl()}${FAT_GEO_CONTROL_PATH}`);
  expect(res.status()).toBe(200);
  return (await res.json()) as GeoState;
}

/** Back to working services: every outage spec's afterEach. */
export const geoUp = (request: APIRequestContext) => setGeo(request, { nominatim: "up", postcodes: "up" });

/** A fresh place name the fakes answer as a town at Denton's centre (`OUTAGE_PLACE_PATTERN`). */
export function outageName(): string {
  const letters = Array.from({ length: 5 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("");
  return `Dentonx${letters}`;
}

// ── The rail ─────────────────────────────────────────────────────────────────

/** A rail option's box, by its group's input name and its value. */
export const option = (page: Page, group: string, value: string) => page.locator(`#dir-filters input[name="${group}"][value="${value}"]`);

/** The number a rail option shows (the size of the list ticking it gives). */
export async function optionCount(page: Page, group: string, value: string): Promise<number> {
  const label = option(page, group, value).locator("xpath=ancestor::label");
  // textContent, not innerText: an option past the first three sits under "More (N)", hidden.
  const text = (await label.textContent()) ?? "";
  return Number((text.match(/(\d+)\s*$/) ?? [])[1] ?? NaN);
}

/** Every option the rail shows in a group, with its number. */
export async function groupCounts(page: Page, group: string): Promise<Record<string, number>> {
  return page.locator(`#dir-filters input[name="${group}"]`).evaluateAll((els) =>
    Object.fromEntries(
      els.map((el) => {
        const label = el.closest("label");
        const m = (label?.textContent ?? "").match(/(\d+)\s*$/);
        return [(el as HTMLInputElement).value, m ? Number(m[1]) : NaN];
      }),
    ),
  );
}

/** Tick an option and wait for the address to carry it (a tick applies in place). */
export async function tick(page: Page, group: string, value: string): Promise<void> {
  // An option past the first three sits under "More (N)" (spec 4.1): open it
  // first, as a visitor does. A forced click on a box inside a closed
  // <details> lands on whatever is drawn there instead.
  const box = option(page, group, value);
  if (!(await box.isVisible())) {
    const more = box.locator("xpath=ancestor::details[contains(@class,'facet-more')][1]");
    if ((await more.count()) > 0 && (await more.getAttribute("open")) === null) await more.locator("> summary").click();
  }
  await box.check({ force: true });
  await page.waitForURL((u) => u.searchParams.getAll(group).includes(value));
}
