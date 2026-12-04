import { expect, test, type Page } from "@playwright/test";

import { ensureListed, loginAsAdmin, SEEDED_ADMIN_EMAIL as ME } from "./_auth";
import { SEEDED_HOME } from "./_fixtures";

// A member edits their own record from /account: the public profile (what Find
// a therapist shows) and the private account details, each through its own
// link. The seeded admin is a member too, so it edits its OWN record.
//
// 🛑 `ensureListed` PUTS THIS RECORD IN FIND A THERAPIST, so everything typed
// here is public. Each test snapshots the fields it writes through the admin
// record and an `afterEach` puts them back, asserted. `PATCH /api/members/<id>`
// writes exactly the keys it is given (services/members-update.ts `updateMember`),
// where the profile form would rewrite every field on the page.

const EDITED_FIELDS = [
  "bio", "tradingName", "website", "registeredWith", "memberOf", "languages", "settings", "clientTypes", "workTypes",
  "phone", "address", "addressLine2", "town",
] as const;
type Body = { body: string; number?: string; name?: string };
type Edited = Record<Exclude<(typeof EDITED_FIELDS)[number], "registeredWith" | "memberOf">, string | string[]> & { registeredWith: Body[]; memberOf: Body[] };

/** `/api/members` takes no search argument, so the match is made here. */
async function myMemberId(page: Page): Promise<string> {
  const res = await page.request.get("/api/members");
  expect(res.ok(), `reading the People list failed: ${res.status()}`).toBe(true);
  const { members } = (await res.json()) as { members: { id: string; email: string }[] };
  const me = members.find((m) => m.email === ME);
  expect(me, `${ME} is not in /api/members, so this spec cannot put back what it edits`).toBeTruthy();
  return me!.id;
}

async function readEdited(page: Page, id: string): Promise<Edited> {
  const res = await page.request.get(`/api/members/${id}`);
  expect(res.ok(), `reading member ${id} failed: ${res.status()}`).toBe(true);
  const { member } = (await res.json()) as { member: Edited };
  return Object.fromEntries(EDITED_FIELDS.map((k) => [k, member[k]])) as Edited;
}

/**
 * The baseline, with this spec's own fingerprints cleared first: a run that died
 * between the save and the restore would otherwise hand its values to the next
 * run as "before". The seed gives the admin none of these values.
 */
async function baselineEdited(page: Page, id: string, origin: string): Promise<Edited> {
  const found = await readEdited(page, id);
  const litter: Partial<Record<keyof Edited, string | Body[]>> = {};
  if (found.registeredWith.some((r) => r.number === BACP_NUMBER)) litter.registeredWith = found.registeredWith.filter((r) => r.body !== "BACP");
  if (found.memberOf.some((m) => m.body === "PINK")) litter.memberOf = found.memberOf.filter((m) => m.body !== "PINK");
  if (found.bio === BIO) litter.bio = "";
  if (found.tradingName === "Riverside Therapy") litter.tradingName = "";
  if (String(found.website).includes("riverside-therapy.example")) litter.website = "";
  if (found.phone === PHONE) litter.phone = "";
  if (found.address === "1 Test Street") litter.address = "";
  if (found.addressLine2 === "Flat 2") litter.addressLine2 = "";
  if (Object.keys(litter).length === 0) return found;
  const res = await page.request.patch(`/api/members/${id}`, { headers: { origin }, data: litter });
  expect(res.ok(), `clearing a previous run's leftovers on ${ME}: ${res.status()} ${await res.text()}`).toBe(true);
  return readEdited(page, id);
}

/** Put back only the fields that moved (writing `town` unchanged would re-run
 *  the home geocode), and prove it. */
async function restoreEdited(page: Page, id: string, before: Edited, origin: string): Promise<void> {
  const now = await readEdited(page, id);
  const changed = EDITED_FIELDS.filter((k) => JSON.stringify(now[k]) !== JSON.stringify(before[k]));
  if (changed.length > 0) {
    // The Origin header is required: middleware answers a state-changing request
    // without one with 403 before the handler runs.
    const res = await page.request.patch(`/api/members/${id}`, { headers: { origin }, data: Object.fromEntries(changed.map((k) => [k, before[k]])) });
    expect(res.ok(), `putting ${ME} back: ${res.status()} ${await res.text()}`).toBe(true);
  }
  expect(await readEdited(page, id), `${ME} is not as this run found them, so the edit reached the directory`).toEqual(before);
}

const BIO = "Existential practitioner. Test bio";
const BACP_NUMBER = "990011";
const PHONE = "0207 946 0000";

const newsletterBox = (page: Page) => page.locator('#email-prefs input[name="cat:newsletter"]');

/** Tick the newsletter category again if a test left it off. */
async function restoreNewsletter(page: Page): Promise<void> {
  await page.goto("/account/details");
  if (!(await newsletterBox(page).isChecked())) {
    await newsletterBox(page).check();
    await Promise.all([page.waitForURL(/prefs=1/), page.locator("#email-prefs").getByRole("button", { name: "Save preferences" }).click()]);
  }
  await expect(newsletterBox(page), "the newsletter category must be back on").toBeChecked();
}

/**
 * 🛑 THE PUT-BACK IS A HOOK, NOT A `finally`. Once a test runs out of time,
 * Playwright refuses every page and request call it makes, so a put-back in a
 * `finally` throws "Test timeout … exceeded" from its own first call, and that
 * error REPLACES the one naming the step that used the time, leaving the seeded
 * admin's public profile edited for every spec after this one. `afterEach` gets
 * a timeout of its own, so the put-back runs and the error stays where it
 * happened.
 */
let toRestore: { id: string; before: Edited; origin: string; newsletter: boolean } | undefined;
let toUnlist: { id: string; origin: string } | undefined;
test.afterEach(async ({ page }) => {
  const r = toRestore;
  toRestore = undefined;
  if (r) {
    if (r.newsletter) await restoreNewsletter(page);
    await restoreEdited(page, r.id, r.before, r.origin);
  }
  const u = toUnlist;
  toUnlist = undefined;
  if (u) await unlistAsSeeded(page, u.id, u.origin);
});

/**
 * Undo `ensureListed`: unlisted, at the seed's postcode, as seed.ts starts the
 * admin, asserted. Left listed at SW1A 1AA, the admin would be a member at
 * the postcode admin-people-map-place.spec.ts searches for.
 */
async function unlistAsSeeded(page: Page, id: string, origin: string): Promise<void> {
  // 🛑 A 303 EITHER WAY, so the Location is the answer.
  const off = await page.request.post("/api/account/listing", { form: { returnTo: "/account" }, headers: { origin }, maxRedirects: 0 });
  expect(off.headers()["location"] ?? "", `unlisting ${ME}`).toMatch(/[?&]listing=saved/);
  const res = await page.request.patch(`/api/members/${id}`, { headers: { origin }, data: { postcode: SEEDED_HOME.postcode } });
  expect(res.ok(), `putting ${ME}'s postcode back: ${res.status()} ${await res.text()}`).toBe(true);
  const after = await page.request.get(`/api/members/${id}`);
  const { member } = (await after.json()) as { member: { postcode: string | null; directoryOptIn: boolean } };
  expect({ postcode: member.postcode, listed: member.directoryOptIn }, `${ME} is back as seeded`).toEqual({ postcode: SEEDED_HOME.postcode, listed: false });
}

test.beforeEach(async ({ page, baseURL }) => {
  await loginAsAdmin(page);
  // Armed before the arrange, so a half-made listing is put back too.
  toUnlist = { id: await myMemberId(page), origin: new URL(baseURL!).origin };
  // "Edit public profile" exists only while the listing is on.
  await ensureListed(page);
});

test("a member edits their public profile, and every field holds", async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const id = await myMemberId(page);
  const before = await baselineEdited(page, id, origin);
  const mode = (value: string) => page.locator(`[data-practice-mode-option="${value}"] input[type=radio]`);
  toRestore = { id, before, origin, newsletter: false };

  await page.goto("/account");
  await page.getByRole("link", { name: "Edit public profile" }).click();
  await expect(page).toHaveURL(/\/account\/profile$/);

  await page.getByPlaceholder(/A few sentences about your practice/).fill(BIO);
  await page.locator('input[name="tradingName"]').fill("Riverside Therapy");
  await page.locator('input[name="website1"]').fill("riverside-therapy.example"); // no scheme
  // Registered with BACP, its number in the box that shows once it is ticked;
  // a member of Pink Therapy.
  const bacpNumber = page.locator('input[name="reg-number:BACP"]');
  await expect(bacpNumber).toBeHidden();
  await page.locator('input[name="reg:BACP"]').check();
  await bacpNumber.fill(BACP_NUMBER);
  await page.locator('input[name="member:PINK"]').check();
  await page.locator('input[name="lang:Italian"]').check();
  await page.locator('input[name="otherLanguages"]').fill("Galician");
  // "You work with": how (one radio, always one answer), who and what.
  await mode("online").check();
  await page.locator('input[name="client:Families"]').check();
  await page.locator('input[name="work:Coaching"]').check();
  await Promise.all([page.waitForURL(/\/account\/profile\?saved=1$/), page.getByRole("button", { name: "Save profile" }).click()]);
  await expect(page.getByText("Your profile has been saved.")).toBeVisible();

  await page.goto("/account/profile");
  await expect(page.getByPlaceholder(/A few sentences about your practice/)).toHaveValue(BIO);
  await expect(page.locator('input[name="tradingName"]')).toHaveValue("Riverside Therapy");
  await expect(page.locator('input[name="website1"]'), "a scheme-less website is stored as https").toHaveValue("https://riverside-therapy.example");
  await expect(page.locator('input[name="reg:BACP"]')).toBeChecked();
  await expect(page.locator('input[name="reg-number:BACP"]')).toHaveValue(BACP_NUMBER);
  await expect(page.locator('input[name="member:PINK"]')).toBeChecked();
  await expect(page.locator('input[name="lang:Italian"]')).toBeChecked();
  await expect(page.locator('input[name="otherLanguages"]')).toHaveValue("Galician");
  await expect(mode("online")).toBeChecked();
  await expect(mode("both")).not.toBeChecked();
  await expect(page.locator('input[name="client:Families"]')).toBeChecked();
  await expect(page.locator('input[name="work:Coaching"]')).toBeChecked();
});

test("a member edits their private details and email preferences, and both hold", async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const id = await myMemberId(page);
  const before = await baselineEdited(page, id, origin);
  const prefs = page.locator("#email-prefs");
  const newsletter = () => page.locator('#email-prefs input[name="cat:newsletter"]');
  toRestore = { id, before, origin, newsletter: true };

  await page.goto("/account");
  await page.getByRole("link", { name: "Edit your details" }).click();
  await expect(page).toHaveURL(/\/account\/details$/);

  // The address is asked for once, in its parts.
  await page.locator('input[name="phone"]').fill(PHONE);
  await page.locator('input[name="address"]').fill("1 Test Street");
  await page.locator('input[name="addressLine2"]').fill("Flat 2");
  await page.locator('input[name="town"]').fill("London");
  await Promise.all([page.waitForURL(/\/account\/details\?saved=1$/), page.getByRole("button", { name: "Save details" }).click()]);

  await page.goto("/account/details");
  await expect(page.locator('input[name="phone"]')).toHaveValue(PHONE);
  await expect(page.locator('input[name="address"]')).toHaveValue("1 Test Street");
  await expect(page.locator('input[name="addressLine2"]')).toHaveValue("Flat 2");
  await expect(page.locator('input[name="town"]')).toHaveValue("London");
  await expect(page.getByRole("button", { name: "Change password" })).toBeVisible();

  // Email preferences: a no-JS form. Unticking one category is an opt-out
  // from that category alone; the rest and the master switch stay on.
  await expect(prefs.locator('input[name="marketing"]')).toBeChecked();
  for (const cat of ["newsletter", "announcements"]) {
    const box = prefs.locator(`input[name="cat:${cat}"]`);
    if (!(await box.isChecked())) await box.check();
  }
  await newsletter().uncheck();
  await Promise.all([page.waitForURL(/prefs=1/), prefs.getByRole("button", { name: "Save preferences" }).click()]);

  await page.goto("/account/details");
  await expect(newsletter()).not.toBeChecked();
  await expect(page.locator('#email-prefs input[name="cat:announcements"]')).toBeChecked();
  await expect(page.locator('#email-prefs input[name="marketing"]')).toBeChecked();
});
