import { expect, test, type Locator, type Page } from "@playwright/test";

import { SEEDED_ADMIN_EMAIL as ADMIN_EMAIL, signInAsAdminApi } from "./_auth";
import { SEEDED_HOME } from "./_fixtures";

import { NEW_LOCATION, locationField } from "../../src/lib/work-location-form";

/**
 * 🛑 /account/profile MUST NOT DISCARD A TYPED PRACTICE-LOCATION EDIT.
 *
 * Every field on the page, the practice-address cards included, joins one form,
 * and every button posts all of it: "Save profile", a card's "Save this
 * address", Enter in a text field. A town typed into a card is saved by Save
 * profile; a profile field typed beside a card is saved by the card's button.
 *
 * 🛑 AND IT RUNS WITH JAVASCRIPT OFF. The section is plain form POSTs so a
 * member on a phone on a train is not stuck, so there is no `beforeunload`
 * prompt to catch a loss: the JS-off run is the requirement, and the JS-on run
 * proves the enhancement did not undo it.
 *
 * The cards are `components/PlaceList.tsx`, each a `<details>` disclosure. A
 * closed card keeps its inputs in the DOM and submits them; the service skips a
 * card whose fields are unchanged. What the route does with each press is
 * pinned in account-profile-no-silent-loss.integration.
 *
 * Fixture: the seeded admin. Every step arranges its own preconditions at the
 * start and an `afterEach` puts them back, both asserted.
 *
 * 🛑 THE BROWSER IS FOR WHAT IS UNDER TEST, AND NOTHING ELSE. Signing in,
 * listing, the home address and the practice addresses a step starts from are
 * arranged over HTTP (`page.request`, which shares the page's cookie jar), and
 * so is the put-back. Arranged through the pages, each test drove about fifty
 * navigations for a dozen that assert anything, and the put-back needed a live
 * page: a renderer that stalls (it does, at high swap) failed a test whose
 * every step had passed, and one that stalled in a step left no page for the
 * put-back to run on.
 */

const HOME_POSTCODE = "SW1A 1AA";
const PROFILE = "/account/profile";

const origin = (): string => new URL(test.info().project.use.baseURL ?? "http://localhost:4321").origin;

/** The empty card at the foot of the list, the "Add another work address" disclosure. */
const addCard = (page: Page) => page.locator('[data-place-card="add"]');
const freshField = (page: Page, field: "label" | "town" | "postcode") =>
  addCard(page).locator(`input[name="${locationField(NEW_LOCATION, field)}"]`);
/** The saved cards' towns: every namespaced group except the empty one. */
const cardTowns = (page: Page) =>
  page.locator(`input[name^="loc:"][name$=":town"]:not([name="${locationField(NEW_LOCATION, "town")}"])`);
const workCards = (page: Page) => page.locator('[data-place-card="work"]');
/** "I see clients here" on the home card. */
const homeToggle = (page: Page) => page.locator("[data-place-home-toggle] input[type=checkbox]");
const saveProfile = (page: Page) => page.getByRole("button", { name: "Save profile" });

/**
 * Open or close a disclosure. By its `open` attribute, not `evaluate`: half of
 * this spec runs with JavaScript off, where `page.evaluate` cannot run.
 */
async function setDisclosure(details: Locator, open: boolean): Promise<void> {
  if (((await details.getAttribute("open")) !== null) === open) return;
  await details.locator("summary").first().click();
}

/** A work card is an <li> wrapping the <details>; the add card IS the <details>. */
const setWorkCard = (card: Locator, open: boolean) => setDisclosure(card.locator("details").first(), open);

async function openAddCard(page: Page): Promise<void> {
  await setDisclosure(addCard(page), true);
  await expect(freshField(page, "town")).toBeVisible();
}

// ── Arranged over HTTP ──────────────────────────────────────────────────────

type Placement = { optedIn: boolean; useHome: boolean; locations: { id: string; label: string | null; town: string | null }[] };

/** Signs the PAGE in (the jar is shared) and returns the admin's member id. */
async function signInAsMe(page: Page): Promise<string> {
  await signInAsAdminApi(page.request, origin());
  const res = await page.request.get("/api/members");
  expect(res.ok(), `reading the People list: ${res.status()}`).toBe(true);
  const { members } = (await res.json()) as { members: { id: string; email: string }[] };
  const me = members.find((m) => m.email === ADMIN_EMAIL);
  expect(me, `${ADMIN_EMAIL} must be in the seed (src/db/seed.ts)`).toBeTruthy();
  return me!.id;
}

async function placement(page: Page, id: string): Promise<Placement> {
  const res = await page.request.get(`/api/members/${id}/work-locations`);
  expect(res.ok(), `reading ${ADMIN_EMAIL}'s listing: ${res.status()}`).toBe(true);
  return (await res.json()) as Placement;
}

/** Writes exactly these fields through the office's route, and reads them back. */
async function patchMe(page: Page, id: string, fields: Record<string, string>): Promise<void> {
  const res = await page.request.patch(`/api/members/${id}`, { headers: { origin: origin() }, data: fields });
  expect(res.ok(), `setting ${Object.keys(fields).join(", ")} on ${ADMIN_EMAIL}: ${res.status()} ${await res.text()}`).toBe(true);
  const after = await page.request.get(`/api/members/${id}`);
  expect(after.ok(), `reading ${ADMIN_EMAIL} back`).toBe(true);
  const { member } = (await after.json()) as { member: Record<string, unknown> };
  for (const [key, want] of Object.entries(fields)) expect(String(member[key] ?? ""), `${key} did not take`).toBe(want);
}

/** The listing switch's own route. 🛑 A 303 EITHER WAY, so the Location is the answer. */
async function setListed(page: Page, listed: boolean): Promise<void> {
  const res = await page.request.post("/api/account/listing", {
    form: listed ? { returnTo: "/account", directoryOptIn: "on" } : { returnTo: "/account" },
    headers: { origin: origin() },
    maxRedirects: 0,
  });
  expect(res.headers()["location"] ?? "", `${listed ? "listing" : "unlisting"} ${ADMIN_EMAIL}`).toMatch(/[?&]listing=saved/);
}

/** Home published, so a removal is never refused for leaving a listed member with nowhere to be. */
async function publishHome(page: Page, id: string): Promise<void> {
  const res = await page.request.patch(`/api/members/${id}/work-locations`, { headers: { origin: origin() }, data: { useHome: true } });
  expect(res.ok(), `publishing ${ADMIN_EMAIL}'s home address: ${res.status()} ${await res.text()}`).toBe(true);
}

async function removeAllLocations(page: Page, id: string): Promise<void> {
  for (const loc of (await placement(page, id)).locations) {
    // 🛑 The Origin header: a bodyless DELETE without one is refused 403.
    const res = await page.request.delete(`/api/members/${id}/work-locations/${loc.id}`, { headers: { origin: origin() } });
    expect(res.ok(), `removing "${loc.label}": ${res.status()} ${await res.text()}`).toBe(true);
  }
}

/**
 * Placeable at the home postcode, listed, home published, no trading name, and
 * exactly the practice addresses given, in that order. Every step calls it for
 * itself, because each step writes.
 */
async function arrange(page: Page, id: string, addresses: { label: string; town: string }[]): Promise<void> {
  // Placeable first: being listed needs somewhere to be found.
  await patchMe(page, id, { postcode: HOME_POSTCODE, town: "London", tradingName: "" });
  await setListed(page, true);
  await publishHome(page, id);
  await removeAllLocations(page, id);
  for (const a of addresses) {
    const res = await page.request.post(`/api/members/${id}/work-locations`, {
      headers: { origin: origin() },
      data: { label: a.label, town: a.town, postcode: "" },
    });
    expect(res.ok(), `adding "${a.label}": ${res.status()} ${await res.text()}`).toBe(true);
  }
  const now = await placement(page, id);
  expect(now, "arranged: listed, with the home address published").toMatchObject({ optedIn: true, useHome: true });
  expect(now.locations.map((l) => l.town), "arranged: the practice addresses").toEqual(addresses.map((a) => a.town));
}

/** Back to the seed: no practice addresses, unlisted, no trading name, the seeded home address. */
async function reset(page: Page, id: string): Promise<void> {
  await publishHome(page, id);
  await removeAllLocations(page, id);
  await setListed(page, false);
  await patchMe(page, id, { ...SEEDED_HOME, tradingName: "" });
  expect(await placement(page, id), `${ADMIN_EMAIL} is back as seeded`).toMatchObject({ optedIn: false, locations: [] });
}

const FIRST_ROOMS = [{ label: "First rooms", town: "Clapham" }];

/**
 * 🛑 THE PUT-BACK IS A HOOK, NOT A `finally`. Once a test runs out of time,
 * Playwright refuses every page and request call it makes, so a put-back in a
 * `finally` throws "Test timeout … exceeded" from its own first call, and that
 * error REPLACES the one naming the step that used the time: the report blames
 * `publishHome` in the put-back for a stall somewhere else, and the seeded admin
 * is left listed with a trading name for every spec after this one. `afterEach`
 * gets a timeout of its own (Playwright's after-hooks slot), so the put-back
 * runs and the error stays where it happened.
 */
let toReset: string | undefined;
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  const id = toReset;
  toReset = undefined;
  if (id) await reset(page, id);
});

for (const javaScriptEnabled of [true, false]) {
  test.describe(`the public profile keeps what was typed (JavaScript ${javaScriptEnabled ? "on" : "off"})`, () => {
    test.use({ javaScriptEnabled });

    test("🛑 nothing typed on the public profile is silently discarded", async ({ page }) => {
      test.setTimeout(2 * 25_000);
      toReset = await signInAsMe(page);
      const me = toReset;

      await test.step("a town typed into a practice location survives Save profile", async () => {
        await arrange(page, me, FIRST_ROOMS);
        await page.goto(PROFILE);
        const card = workCards(page).first();
        await setWorkCard(card, true);
        await card.locator('input[name^="loc:"][name$=":town"]').fill("Probetown");
        // Closed again before the save: collapsing is a reading decision, never a saving one.
        await setWorkCard(card, false);
        await Promise.all([page.waitForURL(/saved=1|wlsaved=|wlerror=/), saveProfile(page).click()]);
        await page.goto(PROFILE);
        await expect(cardTowns(page)).toHaveValue("Probetown");
      });

      await test.step("an address typed into the disclosure is added by Save profile", async () => {
        await arrange(page, me, FIRST_ROOMS);
        await page.goto(PROFILE);
        await openAddCard(page);
        await freshField(page, "label").fill("Second rooms");
        await freshField(page, "town").fill("Margate");
        await Promise.all([page.waitForURL(/saved=1|wlsaved=|wlerror=/), saveProfile(page).click()]);
        await page.goto(PROFILE);
        await expect(cardTowns(page)).toHaveCount(2);
        await expect(cardTowns(page).nth(0)).toHaveValue("Clapham");
        await expect(cardTowns(page).nth(1)).toHaveValue("Margate");
      });

      await test.step("a profile field typed beside it is saved by the card's own button", async () => {
        await arrange(page, me, FIRST_ROOMS);
        await page.goto(PROFILE);
        await page.locator('input[name="tradingName"]').fill("Riverside Therapy");
        const card = workCards(page).first();
        await setWorkCard(card, true);
        await card.locator('input[name^="loc:"][name$=":town"]').fill("Peckham");
        await Promise.all([
          page.waitForURL(/wlsaved=|wlerror=/),
          card.getByRole("button", { name: "Save this address" }).click(),
        ]);
        await page.goto(PROFILE);
        await expect(page.locator('input[name="tradingName"]')).toHaveValue("Riverside Therapy");
        await expect(cardTowns(page)).toHaveValue("Peckham");
      });

      // Enter submits with the form's FIRST submit button, so the page puts a
      // hidden "Save profile" first; otherwise Enter would fire a card's button.
      await test.step("🛑 Enter in a text field saves the profile rather than firing a card's own button", async () => {
        await arrange(page, me, FIRST_ROOMS);
        await page.goto(PROFILE);
        await expect(homeToggle(page)).toBeChecked();
        await page.locator('input[name="tradingName"]').fill("Riverside Therapy");
        await Promise.all([
          page.waitForURL(/saved=1|wlsaved=|wlerror=/),
          page.locator('input[name="tradingName"]').press("Enter"),
        ]);
        await expect(page).toHaveURL(/[?&]saved=1/);
        await page.goto(PROFILE);
        await expect(page.locator('input[name="tradingName"]')).toHaveValue("Riverside Therapy");
        await expect(homeToggle(page)).toBeChecked();
      });
    });
  });
}

/**
 * 🛑 A PRACTICE ADDRESS TYPED BEFORE THE ISLAND HYDRATES IS NOT OVERWRITTEN BY
 * IT. The list is server-rendered and usable before its JavaScript lands, so a
 * member on a slow connection types into it first; the fields are uncontrolled,
 * so neither the hydration commit nor the first render after it writes over
 * what was typed. The page's scripts are held back with `page.route`, so the
 * typing lands before hydration on any machine (CPU throttling slows
 * Playwright as much as the page). The page has loaded nothing before the
 * route, and an intercepted context fetches with its cache off, so every script
 * comes through the delay. JavaScript-on only: with it off there is no
 * hydration to race.
 */
test("🛑 a practice address typed BEFORE the island hydrates is not overwritten by it", async ({ page }) => {
  test.setTimeout(60_000);
  toReset = await signInAsMe(page);
  await arrange(page, toReset, []);

  await page.route(/\.(js|jsx|tsx)(\?|$)/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await route.continue();
  });
  await page.goto(PROFILE);

  await openAddCard(page);
  await freshField(page, "label").fill("First rooms");
  await freshField(page, "town").fill("Clapham");

  await page.waitForFunction(
    () => {
      const island = document.querySelector('[data-place-card="add"]')?.closest("astro-island");
      return !!island && !island.hasAttribute("ssr");
    },
    null,
    { timeout: 30_000 },
  );

  // One keystroke after hydration reaches the first render after it.
  await freshField(page, "postcode").fill("SW4 7AA");
  await expect(freshField(page, "label")).toHaveValue("First rooms");
  await expect(freshField(page, "town")).toHaveValue("Clapham");

  await Promise.all([
    page.waitForURL(/wlsaved=|wlerror=/),
    addCard(page).getByRole("button", { name: "Save this address" }).click(),
  ]);
  await page.goto(PROFILE);
  await expect(cardTowns(page)).toHaveCount(1);
  await expect(cardTowns(page)).toHaveValue("Clapham");
});
