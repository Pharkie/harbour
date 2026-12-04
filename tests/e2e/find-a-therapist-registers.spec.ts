import { expect, test } from "@playwright/test";

import { withDb } from "./_db";
import { ORG_SHORT_NAME } from "../../src/lib/org";
import { countLine, option, optionCount, readRows, search, tick } from "./_fat";

// Registered with and Member of ; lib/member-options.ts and
// docs/find-a-therapist-spec.md 4.2): both lists are "both" filter groups;
// UKCP through the organisation is derived; each register links to its own; a typed
// name is shown and searched but never a filter option.
//
// The typed-name and register-name searches are the server table's rows
// (tests/integration/find-a-therapist-search-table.integration.test.ts, 4.5).
//
// One synthetic therapist, arranged here and removed after, with a surname and
// typed names nobody in the seed holds.

const EMAIL = "wren.tregothnan@registers-e2e.example.org";
const SLUG = "registers-e2e-wren-tregothnan";

test.use({ viewport: { width: 1280, height: 900 } });

test.beforeAll(async () => {
  await withDb(async (sql) => {
    await sql`delete from memberships where member_id in (select id from members where email = ${EMAIL})`;
    await sql`delete from members where email = ${EMAIL}`;
    const [tier] = await sql<{ id: string }[]>`select id from membership_tiers where slug = 'uk-member'`;
    const [row] = await sql<{ id: string }[]>`
      insert into members (email, first_name, last_name, slug, directory_opt_in, directory_use_home_address, ukcp_registered,
        accreditation, registered_with, member_of, ukcp_number, bio, languages, town, country, postcode, latitude, longitude, placed_country)
      values (${EMAIL}, 'Wren', 'Tregothnan', ${SLUG}, true, true, true,
        'UKCP', ${sql.json([{ body: "BACP", number: "554433" }, { body: "another", name: "Texas Board of Examiners", number: "77" }])},
        ${sql.json([{ body: "PINK" }, { body: "other", name: "Hearthstone Collective" }])}, null,
        'Wren Tregothnan is an existential psychotherapist.', 'English', 'Truro', 'United Kingdom', 'TR1 2AA', 50.263, -5.051, 'United Kingdom')
      returning id`;
    await sql`
      insert into memberships (member_id, tier_id, status, renewal_type, started_at, current_period_end)
      values (${row!.id}, ${tier!.id}, 'active', 'manual', now() - interval '1 year', now() + interval '1 year')`;
  });
});

test.afterAll(async () => {
  await withDb(async (sql) => {
    await sql`delete from memberships where member_id in (select id from members where email = ${EMAIL})`;
    await sql`delete from members where email = ${EMAIL}`;
    const [n] = await sql<{ n: number }[]>`select count(*)::int as n from members where email = ${EMAIL}`;
    expect(n?.n, "the synthetic therapist removed").toBe(0);
  });
});

test("the profile lists the registers, UKCP through the organisation first, each linked to its register, then Member of", async ({ page }) => {
  await page.goto(`/find-a-therapist/${SLUG}`);
  const lines = page.locator("[data-registers] p");
  await expect(lines.nth(0)).toHaveText(
    `Registered with: UK Council for Psychotherapy (UKCP), through the ${ORG_SHORT_NAME} ↗ · British Association for Counselling and Psychotherapy (BACP) 554433 ↗ · Texas Board of Examiners 77`,
  );
  await expect(lines.nth(1)).toHaveText("Member of: Pink Therapy, Hearthstone Collective");
  await expect(page.getByRole("link", { name: "British Association for Counselling and Psychotherapy (BACP) 554433 ↗" })).toHaveAttribute("href", "https://www.bacp.co.uk/search/Register?q=554433");
  await expect(page.getByRole("link", { name: `UK Council for Psychotherapy (UKCP), through the ${ORG_SHORT_NAME} ↗` })).toHaveAttribute("href", "https://www.psychotherapy.org.uk/find-a-therapist/");
  await expect(page.getByRole("link", { name: /Texas/ })).toHaveCount(0);
});

test("the results row says the registers' short names", async ({ page }) => {
  await search(page, "Tregothnan");
  const [row] = await readRows(page);
  expect(row?.name).toBe("Wren Tregothnan");
  expect(row?.detail).toContain("UKCP, BACP, Texas Board of Examiners");
});

test("Member of is a both group: Pink Therapy, then BPS, lists those who belong to both", async ({ page }) => {
  await page.goto("/find-a-therapist");
  const pink = await optionCount(page, "member", "PINK");
  expect(pink).toBeGreaterThan(0);
  await tick(page, "member", "PINK");
  await expect(countLine(page)).toHaveText(new RegExp(`^${pink} therapists?\\b`));
  const both = await optionCount(page, "member", "BPS");
  expect(both, "BPS counts within the Pink Therapy list").toBeLessThanOrEqual(pink);
  await expect(option(page, "member", "PINK")).toBeChecked();
});
