import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { loginAsAdmin } from "./_auth";
import { createFixtureEvent, deleteFixtureEvent, type FixtureEvent } from "./_event-fixture";

// The People list's filters: a report row lands on the list with its filter
// APPLIED (ticked in the rail, not merely in the URL), a filter saves as a
// personal view that is also an email audience, and the Spoke at group finds an
// event by search.

test.beforeEach(async ({ page }) => loginAsAdmin(page));

test("the people list loads only on the screens that read it, and still loads after navigating there", async ({ page }) => {
  const isList = (url: string) => new URL(url).pathname === "/api/members";
  const listRequests: string[] = [];
  page.on("request", (r) => {
    if (isList(r.url())) listRequests.push(page.url());
  });
  for (const path of ["/admin/emails", "/admin/events", "/admin/journal"]) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
  }
  expect(listRequests, "Emails, Events and Journal should not load the people list").toEqual([]);

  const loaded = page.waitForResponse((r) => isList(r.url()) && r.ok());
  await page.locator("header nav").getByRole("link", { name: "People" }).click();
  await loaded;
  await expect(page.locator("[data-row]").first()).toBeVisible();
});

test("a report row lands on People filtered by its tier and status, and unticking widens it", async ({ page }) => {
  await page.goto("/admin/reports/membership-breakdown");
  await expect(page.getByRole("heading", { name: "Membership", exact: true })).toBeVisible();
  await expect(page.getByText("Loading…")).toHaveCount(0);

  // Only rows with a drill: the honorary tier has none and can sort first.
  const rows = page.locator('tbody tr[role="button"]', { hasText: /Active|Former member|Pending/ });
  await rows.first().click();
  await expect(page).toHaveURL(/\/admin\/?\?.*status=/);

  // The drill carries the tier's slug; the rail shows its name.
  const url = new URL(page.url());
  const tier = url.searchParams.get("tier");
  const label = { "uk-member": "UK member", "intl-member": "International member", student: "Student member" }[tier ?? ""];
  expect(label, `the drill's tier slug (${tier}) should be one of the seeded joinable tiers`).toBeTruthy();
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${label}\\b`), checked: true })).toBeVisible();
  const status = url.searchParams.get("status");
  expect(status, "the breakdown drills by status as well as tier").toBeTruthy();
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${status}\\b`), checked: true })).toBeVisible();

  // The ticked facets are the whole filter: unticking status widens the list.
  const shown = async () =>
    Number((await page.getByText(/^SHOWING \d/).innerText()).match(/OF ([\d,]+)/)?.[1]?.replace(/,/g, "") ?? "0");
  const filtered = await shown();
  expect(filtered).toBeGreaterThan(0);
  await page.getByRole("checkbox", { name: new RegExp(`^${status}\\b`), checked: true }).uncheck();
  await expect(page.getByRole("checkbox", { name: new RegExp(`^${label}\\b`), checked: true })).toBeVisible();
  await expect.poll(shown).toBeGreaterThan(filtered);
});

test("a filter saves as a personal view, is offered as an audience, and deletes", async ({ page }) => {
  await page.goto("/admin");
  const sidebar = page.getByRole("complementary");
  await sidebar.getByRole("button", { name: /Active members/ }).click();

  await sidebar.getByRole("button", { name: "+ Save current as view" }).click();
  await sidebar.getByPlaceholder("View name…").fill("Lapsing this spring");
  await sidebar.getByRole("button", { name: "Save", exact: true }).click();
  const saved = sidebar.getByRole("button", { name: "Lapsing this spring", exact: true });
  await expect(saved).toBeVisible();

  try {
    await page.goto("/admin/emails/new");
    await expect(page.locator("select").first()).toContainText("Lapsing this spring");
  } finally {
    await page.goto("/admin");
    await sidebar.getByLabel("Delete Lapsing this spring").click();
    const ask = page.getByRole("dialog");
    await expect(ask).toContainText("Delete the saved view “Lapsing this spring”");
    await ask.getByRole("button", { name: "Delete the view" }).click();
    await expect(saved).toHaveCount(0);
  }
});

test("Spoke at finds an event by search, keeps its ticks, and still clears a saved view's deleted event", async ({ page }) => {
  // Six events made and removed through the office's routes, about thirty
  // requests around a short walk through the rail.
  test.setTimeout(90_000);
  const origin = new URL(page.url()).origin;
  const unique = Date.now().toString(36);
  // Six of our own events with a speaker, so the group overflows its cap and
  // draws the search whatever the seed holds.
  const words = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"];
  const list = await page.request.get("/api/members");
  expect(list.ok(), `arrange: GET /api/members: ${list.status()}`).toBeTruthy();
  const { members } = (await list.json()) as { members: { id: string; first: string; last: string; status: string }[] };
  const speaker = members.find((m) => m.status === "Active" && m.first.trim() && m.last.trim());
  expect(speaker, "arrange: an active member to tag as the speaker").toBeTruthy();

  const made: FixtureEvent[] = [];
  let viewId: string | null = null;
  try {
    for (const w of words) {
      const ev = await createFixtureEvent(page.request, origin, { title: `Spoke search ${unique} ${w}` });
      made.push(ev);
      const tagged = await page.request.patch(`/api/events/${ev.id}`, { headers: { origin }, data: { people: [{ memberId: speaker!.id, role: "speaker" }] } });
      expect(tagged.ok(), `arrange: tag the speaker on ${w}: ${tagged.status()} ${await tagged.text()}`).toBeTruthy();
    }
    // A saved view ticking an event that is no longer there.
    const view = await page.request.post("/api/saved-views", { headers: { origin }, data: { name: `Gone event ${unique}`, filter: { spokeAt: [randomUUID()] } } });
    expect(view.ok(), `arrange: save a view on a deleted event: ${view.status()} ${await view.text()}`).toBeTruthy();
    viewId = ((await view.json()) as { view: { id: string } }).view.id;

    await page.goto("/admin");
    await expect(page.locator("[data-row]").first(), "the People rows have loaded").toBeAttached();
    const group = page.getByRole("group", { name: "Spoke at" });
    const search = group.getByRole("searchbox", { name: "Find an event" });

    // Every word typed, in any order, ignoring case.
    await search.fill(`zeta ${unique}`);
    const zeta = group.getByRole("checkbox", { name: new RegExp(`^Spoke search ${unique} Zeta`) });
    await expect(group.getByRole("checkbox")).toHaveCount(1);
    await expect(zeta).toBeVisible();

    // ↓ goes into the options, ↑ comes back; Enter ticks the first match.
    await search.press("ArrowDown");
    await expect(zeta).toBeFocused();
    await zeta.press("ArrowUp");
    await expect(search).toBeFocused();
    await search.press("Enter");
    await expect(zeta).toBeChecked();
    await expect(page.getByText(/^SHOWING 1–1 OF 1$/)).toBeVisible();

    // A tick stays on the rail whatever is typed, so it can always be cleared.
    await search.fill("no event is called this");
    await expect(group.getByText("No matches")).toBeVisible();
    await expect(zeta).toBeChecked();
    // Esc clears the search and the group is whole again.
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await expect.poll(() => group.getByRole("checkbox").count(), "the whole group is back").toBeGreaterThan(1);
    // A click, not uncheck(): the six events share a start minute, so where
    // Zeta sorts once unticked is the database's choice, and past the cap it
    // leaves the rail under More, where uncheck() waits on the removed box.
    await zeta.click();
    await expect(group.getByRole("checkbox", { checked: true })).toHaveCount(0);

    // The saved view's event is gone: it is offered as "Deleted event",
    // ticked, and stays through a search so it can be unticked.
    const sidebar = page.getByRole("complementary");
    const goneView = sidebar.getByRole("button", { name: `Gone event ${unique}`, exact: true });
    // Saved views cap at ten like a facet; the first More on the rail is theirs.
    if (!(await goneView.isVisible())) await sidebar.getByRole("button", { name: /^More/ }).first().click();
    await goneView.click();
    const gone = group.getByRole("checkbox", { name: /^Deleted event/ });
    await expect(gone).toBeChecked();
    await search.fill(`${unique} alpha`);
    await expect(gone).toBeChecked();
    // A click, not uncheck(): unticked, the option has no event behind it and
    // leaves the rail, and uncheck() waits on the box it just removed.
    await gone.click();
    await expect(gone).toHaveCount(0);
  } finally {
    if (viewId) {
      const del = await page.request.delete(`/api/saved-views/${viewId}`, { headers: { origin } });
      expect.soft(del.ok(), `cleanup: delete the saved view: ${del.status()}`).toBeTruthy();
    }
    for (const ev of made) await deleteFixtureEvent(page.request, origin, ev.id);
  }
});

test.describe("on a phone the filters are one bottom sheet", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("it opens as a dialog, names the count at its foot, keeps focus inside, and gives focus back to Filters", async ({ page }) => {
    await page.goto("/admin/people");
    const trigger = page.getByRole("button", { name: /^Filters/ });
    await trigger.click();
    const sheet = page.getByRole("dialog", { name: "Filters" });
    await expect(sheet).toBeVisible();
    await sheet.getByRole("group", { name: "Filing" }).getByRole("checkbox", { name: /Former member/ }).check();
    await expect(trigger).toContainText("Filters · 1");
    await expect(sheet.getByRole("button", { name: /^Show \d+ people$/ })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Clear 1" })).toBeVisible();
    // Tab never leaves the sheet.
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press("Tab");
      expect(await sheet.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect(trigger).toBeFocused();
  });
});
