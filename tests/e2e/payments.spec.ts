import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";
import { adminRows } from "./_rows";

test.beforeEach(async ({ page }) => loginAsAdmin(page));

// Payments is Harbour's ONE money list: a People-style report with free-text
// search, sortable columns, a filter-aware total, CSV export — and a KIND
// facet. The donations-only view is one setting of that facet rather than the
// whole screen (design §128 routes the member record's totals here).
//
// The search box is keyboard-first (↓ to browse, ↵ to open) — the same model as
// the People list.
//
// Assertions stay data-agnostic: the local DB carries imported payments on top of
// the seed, so we don't pin counts to specific names.
// 🛑 `adminRows`, because the list stacks into cards below `lg` (§91) and every
// row is therefore in the DOM twice — the hidden card first. A bare href would
// make `.first()` the invisible copy.
const rowsOf = (page: Page) => adminRows(page, "donations");

type Row = { id: string; memberId: string | null; type: string; kind: string | null; fund: string | null; status: string };
const fetchRows = async (page: Page): Promise<Row[]> => (await (await page.request.get("/api/donations")).json()).contributions as Row[];

// Two tests, not eight: each used to sign in and load the list again to assert
// one thing about it.
test("Payments: search filters the list to an empty state, and ↓ then ↵ from the box opens a record", async ({ page }) => {
  await page.goto("/admin/donations");
  const rows = rowsOf(page);
  await expect(rows.first()).toBeVisible();
  const search = page.getByPlaceholder(/Filter by name or email/i);

  await test.step("search filters the list (empty state on no match)", async () => {
    await search.fill("zzzznotarealpayer");
    await expect(page.getByText("No payments match this filter.")).toBeVisible();
    await expect(rows).toHaveCount(0);
    await search.fill("");
    await expect(rows.first()).toBeVisible();
  });

  await test.step("↓ then ↵ from the search box opens a record", async () => {
    await search.click();
    await search.press("ArrowDown");
    await search.press("Enter");
    await expect(page).toHaveURL(/\/admin\/donations\/[0-9a-f-]{36}$/);
  });
});

test("Payments: one money list, with donations as a facet of it", async ({ page }) => {
  const all = await fetchRows(page);
  const sidebar = page.getByRole("complementary");
  const rows = rowsOf(page);

  // 🛑 THE POINT OF THE SCREEN. Every kind of payment is listed, not only
  // donations, so a member's subscription and ticket payments have a list in
  // the admin.
  await test.step("the list carries more than donations", async () => {
    const kinds = new Set(all.map((r) => r.kind).filter(Boolean));
    expect(kinds.size, "the seed should carry more than one kind of payment").toBeGreaterThan(1);
    expect(all.some((r) => r.type !== "donation"), "the money list must carry non-donation payments").toBe(true);
  });

  // The donations-only view is ONE SETTING of the kind facet, reached by a
  // filter rather than by being the only thing the list can show.
  await test.step("?kind=donation is the donations view, and it is a facet", async () => {
    const gifts = all.filter((r) => r.type === "donation");
    expect(gifts.length, "the seed should carry donations").toBeGreaterThan(0);

    await page.goto("/admin/donations?kind=donation");
    await expect(rows).toHaveCount(gifts.length);
    await expect(page.getByText(`${gifts.length} of ${all.length} payments`)).toBeVisible();

    // It arrived as a TICKED FACET, not as a chip and not as a separate page,
    // so the rail can widen it again without anyone having to find a back button.
    const donationsFacet = sidebar.getByRole("group", { name: "Kind" }).getByRole("checkbox", { name: /Donations/ });
    await expect(donationsFacet).toBeChecked();
    await donationsFacet.uncheck();
    await expect(page).not.toHaveURL(/kind=/);
    await expect(rows).toHaveCount(all.length);
  });

  // Fund and Gift Aid are properties of a GIFT. "No Gift Aid" beside a
  // membership payment is a category error rather than a fact, so the axis only
  // exists where gifts are the whole of the view.
  await test.step("Gift Aid is offered on the donations view and nowhere else", async () => {
    await page.goto("/admin/donations?kind=donation");
    await expect(rows.first()).toBeVisible();
    // The GROUP, not the option of the same name: "Gift Aid" is both.
    await expect(sidebar.getByRole("group", { name: "Gift Aid" })).toBeVisible();

    await page.goto("/admin/donations?kind=membership");
    await expect(rows.first()).toBeVisible();
    await expect(sidebar.getByRole("group", { name: "Gift Aid" })).toHaveCount(0);
    await expect(sidebar.getByRole("group", { name: "Fund" })).toHaveCount(0);
  });

  // 🛑 A FILTER YOU CANNOT SEE IS A FILTER YOU CANNOT CLEAR. Narrowing the kind
  // away from donations hides the Fund group, and a fund left ticked behind it
  // would empty the list with nothing on screen to explain why.
  await test.step("narrowing off donations drops the fund it hid", async () => {
    await page.goto("/admin/donations?kind=donation");
    await expect(rows.first()).toBeVisible();

    const fund = sidebar.getByRole("group", { name: "Fund" }).getByRole("checkbox").first();
    await fund.check();
    const narrowed = await rows.count();
    expect(narrowed).toBeGreaterThan(0);
    expect(narrowed).toBeLessThan(all.length);

    // Now switch the kind to one that has no funds at all.
    await sidebar.getByRole("group", { name: "Kind" }).getByRole("checkbox", { name: /Donations/ }).uncheck();
    await sidebar.getByRole("group", { name: "Kind" }).getByRole("checkbox", { name: /Membership/ }).check();
    await expect(sidebar.getByRole("group", { name: "Fund" })).toHaveCount(0);
    // The rows are the membership ones, not an empty list held down by a fund
    // nobody can see.
    await expect(rows.first()).toBeVisible();
    await expect(rows).toHaveCount(all.filter((r) => r.kind === "membership").length);
  });

  // A stale bookmark should show everything, not nothing.
  await test.step("an unknown kind in the URL is ignored, not obeyed", async () => {
    await page.goto("/admin/donations?kind=nonsense");
    await expect(rows).toHaveCount(all.length);
    await expect(page.getByText(`${all.length} payments`, { exact: true })).toBeVisible();
  });

  // Every row the list draws has to OPEN. A detail that read only
  // `type = 'donation'` would 404 on most of this list.
  await test.step("a non-donation row opens its record", async () => {
    const other = all.find((r) => r.type !== "donation");
    expect(other, "the seed should carry a non-donation payment").toBeTruthy();
    await page.goto(`/admin/donations/${other!.id}`);
    await expect(page.getByText("Payment not found.")).toHaveCount(0);
    // The donation-only facts are absent rather than empty: no fund, no Gift Aid.
    await expect(page.getByText("Fund", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Gift Aid", { exact: true })).toHaveCount(0);
  });
});
