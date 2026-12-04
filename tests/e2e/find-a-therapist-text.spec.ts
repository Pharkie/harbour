import { expect, test, type Page } from "@playwright/test";

import { FAT_MEMBERS, arrangeFatRegister, removeFatRegister, shownName, type FatMember } from "./_fat-register";
import { countLine, geoState, names, rows, search, searchPin, setGeo } from "./_fat";

// Find a Therapist's name and topic searches in a browser:
// docs/find-a-therapist-spec.md, sections 1.1 to 1.6, the rows of section 10
// marked "browser": one end-to-end row of each kind (a topic, a name, a place
// plus topic), the geocoder's deadline, and a search too short to run. The
// rest of the topic and name rules are the server table's rows
// (tests/integration/find-a-therapist-search-table.integration.test.ts) and
// the unit rules (tests/unit/find-a-therapist-rules.test.ts, 1.3 and 1.6).
//
// The seeded register's bios say only "X is an existential psychotherapist
// working in Y", so every topic below counts the synthetic people of
// tests/e2e/_fat-register.ts alone and the number is exact. Where the seed's
// own fields also answer (a language, Areas of experience, a first name), the
// row pins who is in and who is out.

test.use({ viewport: { width: 1280, height: 900 } });
test.beforeAll(arrangeFatRegister);
test.afterAll(removeFatRegister);

const M = FAT_MEMBERS;
const who = (...ms: FatMember[]) => ms.map(shownName).sort();
const listed = async (page: Page) => (await names(page)).sort();

/** A topic row whose number is exact on the seed. */
async function expectTopic(page: Page, q: string, people: FatMember[]) {
  await search(page, q);
  const n = people.length;
  await expect(countLine(page)).toHaveText(`${n} ${n === 1 ? "therapist matches" : "therapists match"} “${q}”`);
  expect(await listed(page)).toEqual(who(...people));
  await expect(searchPin(page, q)).toHaveCount(0);
}

test.describe("§10.1 topics", () => {
  test("§10.1 sex: words that start with it, never Middlesex or Essex, never an address; no search pin", async ({ page }) => {
    await expectTopic(page, "sex", [M.hesterHayes, M.marcusMilton, M.jonahWebb]);
    const shown = await names(page);
    expect(shown).not.toContain(shownName(M.imogenIreland));
    expect(shown).not.toContain(shownName(M.antonVenn));
  });
});

test.describe("§10.2 a place plus topic words", () => {
  test("§10.2 anxiety London and London anxiety: 3 therapists match “anxiety” in London", async ({ page }) => {
    for (const q of ["anxiety London", "London anxiety"]) {
      await search(page, q);
      await expect(countLine(page)).toHaveText("3 therapists match “anxiety” in London");
      expect(await listed(page)).toEqual(who(M.hesterHayes, M.dafyddLewis, M.bryonyAchebeLund));
      await expect(searchPin(page, "London")).toHaveCount(1);
    }
  });

  test("§10.2 Leeds anxiety (uncached): nobody in Leeds, 4 anywhere; at most two geocoder calls, inside the deadline", async ({ page, request }) => {
    await setGeo(request, { clearCalls: true });
    const started = Date.now();
    await search(page, "Leeds anxiety");
    const took = Date.now() - started;
    await expect(countLine(page)).toHaveText(/^No therapists near Leeds, West Yorkshire match “anxiety”\./);
    await expect(page.getByText("4 therapists match “anxiety” anywhere")).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    const { calls } = await geoState(request);
    expect(calls.length, "postcodes.io first, then at most two geocoder calls").toBeLessThanOrEqual(2);
    expect(took, "inside the 3-second deadline, page and all").toBeLessThan(6000);
  });
});

test.describe("§10.2 names", () => {
  test("§10.2 Anna Knowles, Anna, Knowles, Dr Knowles: a name search lists only the people named", async ({ page }) => {
    await search(page, "Anna Knowles");
    await expect(countLine(page)).toHaveText("1 therapist named “Anna Knowles”");
    expect(await names(page)).toEqual([shownName(M.annaKnowles)]);
    for (const q of ["Anna", "Knowles", "Dr Knowles"]) {
      await search(page, q);
      await expect(countLine(page)).toHaveText(new RegExp(`^\\d+ therapists? named “(Dr )?${q.replace(/^Dr /, "")}”$`));
      const shown = await names(page);
      expect(shown).toContain(shownName(M.annaKnowles));
      // Knowles is also a locality: the name wins, and only those named are listed.
      for (const n of shown) expect(n).toMatch(new RegExp(`\\b${q.replace(/^Dr /, "")}\\b`));
      await expect(searchPin(page, "Knowles")).toHaveCount(0);
    }
  });
});

test.describe("§10.2 what finds nobody", () => {
  test("§10.2 N: one letter is too short to search, over the full list", async ({ page }) => {
    await page.goto("/find-a-therapist");
    const all = await rows(page).count();
    await search(page, "N");
    await expect(countLine(page)).toHaveText("“N” is too short to search");
    await expect(rows(page)).toHaveCount(all);
  });
});
