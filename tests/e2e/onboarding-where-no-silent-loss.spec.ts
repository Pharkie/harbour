import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import { signInAsAdminApi } from "./_auth";
import { SEEDED_HOME } from "./_fixtures";

import { LISTING_OPT_IN_FIELD, LISTING_SUBMITTED_FIELD } from "../../src/lib/onboarding-steps";
import { NEW_LOCATION, locationField } from "../../src/lib/work-location-form";
import { mailbox } from "../../src/lib/org";

/**
 * 🛑 STEP 4C OF THE WELCOME WIZARD ("Where you work") MUST NOT DISCARD A TYPED
 * ADDRESS. Every practice address on the step belongs to the step's one form,
 * so "Confirm and continue", the button a wizard trains you to press, saves a
 * corrected town and an address typed into the empty card before it advances.
 *
 * 🛑 AND IT RUNS WITH JAVASCRIPT OFF. The welcome email goes to every migrated
 * member, some reading it on a phone on a train, so there is no `beforeunload`
 * prompt to catch a loss: the JS-off run is the requirement, and the JS-on run
 * proves the enhancement did not undo it. What the route does with each card is
 * pinned in onboarding-where-no-silent-loss.integration.
 *
 * Fixture: the seeded QUALIFIED member (a UK membership, so step 4 is put to
 * them; the student tier carries no listing).
 *
 * 🛑 THE BROWSER IS FOR WHAT IS UNDER TEST: the step's own "Confirm and
 * continue". The member signs in, answers step 4a and has their home address
 * and practice addresses set over HTTP, through the routes the pages post to
 * (step 4a's own form route; the office's member routes for the addresses), and
 * the put-back is an `afterEach` that asserts its work. Arranged through the
 * pages, the JavaScript-on run spent about 30 s on navigations that asserted
 * nothing.
 */

const HOME_POSTCODE = "SW1A 1AA";
/** The seeded qualified login (src/db/seed.ts). */
const MEMBER_EMAIL = mailbox("qualified");

const origin = (): string => new URL(test.info().project.use.baseURL ?? "http://localhost:4321").origin;

/** The empty card at the foot of the step. */
const freshField = (page: Page, field: "label" | "town" | "postcode") =>
  page.locator(`input[name="${locationField(NEW_LOCATION, field)}"]`);

/** The saved cards: every namespaced group except the empty one. */
const cardTowns = (page: Page) =>
  page.locator(`input[name^="loc:"][name$=":town"]:not([name="${locationField(NEW_LOCATION, "town")}"])`);

/**
 * Every address is a `<details>` disclosure (components/PlaceList.tsx). A closed
 * card still posts its fields; these open them only because Playwright will not
 * type into what it cannot see.
 */
async function openCards(page: Page): Promise<void> {
  const summaries = page.locator('[data-place-card="work"] summary');
  const n = await summaries.count();
  for (let i = 0; i < n; i += 1) {
    const open = await page
      .locator('[data-place-card="work"] details')
      .nth(i)
      .evaluate((d) => (d as HTMLDetailsElement).open);
    if (!open) await summaries.nth(i).click();
  }
  if (n > 0) await expect(cardTowns(page).first()).toBeVisible();
}

/** The dashed "Add another work address" card. */
async function openAdd(page: Page): Promise<void> {
  await page.locator('[data-place-card="add"] summary').click();
  await expect(freshField(page, "town")).toBeVisible();
}

// ── Arranged over HTTP ──────────────────────────────────────────────────────

/** The member, signed in on the PAGE's jar (no page load, so the same with
 *  JavaScript off). The redirect target is the answer: a refused password 303s
 *  to /sign-in. */
async function signInAsMember(page: Page): Promise<void> {
  const res = await page.request.post("/api/auth/login", {
    form: { email: MEMBER_EMAIL, password: "harbour-qualified" },
    headers: { origin: origin() },
    maxRedirects: 0,
  });
  expect(res.headers()["location"] ?? "", `signing in as ${MEMBER_EMAIL}`).not.toMatch(/sign-in/);
}

/** The office's session, on a context of its own so the page stays the member's. */
async function officeFor(request: APIRequestContext): Promise<{ api: APIRequestContext; id: string }> {
  await signInAsAdminApi(request, origin());
  const res = await request.get(`/api/members?q=${encodeURIComponent(MEMBER_EMAIL)}`);
  expect(res.ok(), `finding ${MEMBER_EMAIL}: ${res.status()}`).toBe(true);
  const { members = [] } = (await res.json()) as { members?: { id: string; email: string }[] };
  const me = members.find((m) => m.email === MEMBER_EMAIL);
  expect(me, `${MEMBER_EMAIL} must be in the seed (src/db/seed.ts)`).toBeTruthy();
  return { api: request, id: me!.id };
}

/** The home address, written and read back. */
async function setHome(api: APIRequestContext, id: string, postcode: string, town: string): Promise<void> {
  const res = await api.patch(`/api/members/${id}`, { headers: { origin: origin() }, data: { postcode, town } });
  expect(res.ok(), `setting ${MEMBER_EMAIL}'s home to ${postcode}: ${res.status()} ${await res.text()}`).toBe(true);
  const { member } = (await (await api.get(`/api/members/${id}`)).json()) as { member: { postcode?: string; town?: string } };
  expect([member.postcode, member.town], "the home address took").toEqual([postcode, town]);
}

/** Step 4a's own form route, as its radio and button post it. 🛑 A 303 either way. */
async function answerListing(page: Page, yes: boolean, lands: RegExp): Promise<void> {
  const res = await page.request.post("/api/welcome/listing", {
    form: { [LISTING_SUBMITTED_FIELD]: "1", [LISTING_OPT_IN_FIELD]: yes ? "1" : "0" },
    headers: { origin: origin() },
    maxRedirects: 0,
  });
  expect(res.headers()["location"] ?? "", `answering step 4a ${yes ? "yes" : "no"}`).toMatch(lands);
}

async function workLocations(api: APIRequestContext, id: string): Promise<{ id: string; town: string | null }[]> {
  const res = await api.get(`/api/members/${id}/work-locations`);
  expect(res.ok(), `reading ${MEMBER_EMAIL}'s practice addresses: ${res.status()}`).toBe(true);
  return ((await res.json()) as { locations: { id: string; town: string | null }[] }).locations;
}

/** Exactly these practice addresses, in this order. 🛑 The Origin header: a
 *  bodyless DELETE without one is refused 403. */
async function setAddresses(api: APIRequestContext, id: string, addresses: { label: string; town: string }[]): Promise<void> {
  for (const loc of await workLocations(api, id)) {
    const res = await api.delete(`/api/members/${id}/work-locations/${loc.id}`, { headers: { origin: origin() } });
    expect(res.ok(), `removing a practice address: ${res.status()} ${await res.text()}`).toBe(true);
  }
  for (const a of addresses) {
    const res = await api.post(`/api/members/${id}/work-locations`, { headers: { origin: origin() }, data: { ...a, postcode: "" } });
    expect(res.ok(), `adding "${a.label}": ${res.status()} ${await res.text()}`).toBe(true);
  }
  expect((await workLocations(api, id)).map((l) => l.town), "arranged: the practice addresses").toEqual(addresses.map((a) => a.town));
}

const FIRST_ROOMS = [{ label: "First rooms", town: "Clapham" }];

/** Back to the seed: no practice addresses, unlisted, the seeded home address.
 *  A hook, not a `finally`, so a timed-out step keeps its own error
 *  (tests/e2e/CLAUDE.md). */
let toReset: { page: Page; api: APIRequestContext; id: string } | undefined;
test.afterEach(async () => {
  const r = toReset;
  toReset = undefined;
  if (!r) return;
  await setAddresses(r.api, r.id, []);
  await answerListing(r.page, false, /\/welcome\/step\/done/);
  await setHome(r.api, r.id, SEEDED_HOME.postcode, SEEDED_HOME.town);
});

for (const javaScriptEnabled of [true, false]) {
  test.describe(`step 4c keeps what was typed (JavaScript ${javaScriptEnabled ? "on" : "off"})`, () => {
    test.use({ javaScriptEnabled });

    test("🛑 nothing typed at step 4c is silently discarded", async ({ page, request }) => {
      test.setTimeout(2 * 25_000);
      await signInAsMember(page);
      const { api, id } = await officeFor(request);
      toReset = { page, api, id };
      // Placeable first, so a removal is never refused for leaving a listed
      // member with nowhere to be; then listed, since step 4c is skipped for a no.
      await setHome(api, id, HOME_POSTCODE, "London");
      await answerListing(page, true, /\/welcome\/step\/listing-about/);

      await test.step("a town corrected on a saved address survives Confirm and continue", async () => {
        await setAddresses(api, id, FIRST_ROOMS);
        await page.goto("/welcome/step/listing-where");
        await openCards(page);
        await cardTowns(page).fill("Peckham");
        await Promise.all([
          page.waitForURL(/\/welcome\/step\/done/),
          page.getByRole("button", { name: "Confirm and continue" }).click(),
        ]);
        await page.goto("/welcome/step/listing-where");
        await openCards(page);
        await expect(cardTowns(page)).toHaveValue("Peckham");
      });

      await test.step("an address typed into the empty card is added by Confirm and continue", async () => {
        await setAddresses(api, id, FIRST_ROOMS);
        await page.goto("/welcome/step/listing-where");
        await openAdd(page);
        await freshField(page, "label").fill("Second rooms");
        await freshField(page, "town").fill("Margate");
        await Promise.all([
          page.waitForURL(/\/welcome\/step\/done/),
          page.getByRole("button", { name: "Confirm and continue" }).click(),
        ]);
        await page.goto("/welcome/step/listing-where");
        await expect(cardTowns(page)).toHaveCount(2);
        await openCards(page);
        await expect(cardTowns(page).nth(0)).toHaveValue("Clapham");
        await expect(cardTowns(page).nth(1)).toHaveValue("Margate");
      });
    });
  });
}
