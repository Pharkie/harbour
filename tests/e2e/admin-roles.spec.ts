import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";
import { mailbox } from "../../src/lib/org";
import { NEWSLETTER } from "../../src/lib/modules";

// Staff access from the browser (lib/capabilities.ts): each role sees only its
// sections in the nav, a typed URL for any other section bounces to the role's
// landing, the API refuses it too, and a member's record draws only what the
// role may read. The full matrix is tests/integration/people-list-access and
// person-record-access; dev logins are seeded per role (src/db/seed.ts).

async function loginAs(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/sign-in"));
  await page.goto("/admin");
  await page.waitForURL(/\/admin/);
}

/** A current member's id, found the way a role without the People list finds
 *  one: the lookup's name and email. */
async function aMemberId(page: Page): Promise<string> {
  const { people } = (await (await page.request.get("/api/people/lookup?q=example.org&limit=20")).json()) as { people: { id: string; member: boolean }[] };
  const member = people.find((p) => p.member);
  expect(member, "the seed has a current member at example.org").toBeTruthy();
  return member!.id;
}

/**
 * One member's record as a role that reads only part of it: the tabs it may
 * read are drawn, the rest are not, the page does not throw, and no "Not held"
 * stands in for a field it was not sent.
 */
async function expectRecordDraws(page: Page, email: string, password: string, want: { tabs: string[]; absent: string[]; heading?: string }): Promise<void> {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await loginAs(page, email, password);
  await page.goto(`/admin/people/${await aMemberId(page)}`);
  const strip = page.getByRole("tablist", { name: "Member record" });
  // One tab draws no strip.
  if (want.tabs.length === 1) await expect(strip, "no strip for one tab").toHaveCount(0);
  else for (const name of want.tabs) await expect(strip.getByRole("tab", { name, exact: true })).toBeVisible();
  for (const name of want.absent) await expect(strip.getByRole("tab", { name, exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: want.heading ?? want.tabs[0]!, exact: true, level: 2 })).toBeVisible();
  await expect(page.getByText("Not held", { exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
}

const NEWSLETTER_FILE = NEWSLETTER.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");

test("the superadmin reaches Settings by the cog, and Activity and Staff access under Reports, System, where the old addresses no longer go", async ({ page }) => {
  await loginAsAdmin(page);
  const header = page.locator("header");
  await expect(header.locator("nav").getByRole("link", { name: "Settings" })).toHaveCount(0);
  await header.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  for (const name of ["Activity", "Staff access"]) await expect(page.getByRole("heading", { name, level: 2 })).toHaveCount(0);

  await page.goto("/admin/reports");
  const system = page.locator("section", { has: page.getByText("System", { exact: true }) });
  await system.getByRole("link", { name: /Staff access/ }).click();
  await expect(page).toHaveURL(/\/admin\/reports\/staff-access$/);
  await expect(page.getByRole("heading", { name: "Staff access", level: 1 })).toBeVisible();
  await page.goto("/admin/reports");
  await system.getByRole("link", { name: /Activity/ }).click();
  await expect(page).toHaveURL(/\/admin\/reports\/activity$/);
  await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();

  // No redirect: the old Settings addresses fall to the admin's catch-all.
  for (const old of ["/admin/settings/staff-access", "/admin/settings/activity"]) {
    await page.goto(old);
    await expect(page, old).toHaveURL(/\/admin\/?$/);
  }
});

test("the Membership secretary's Reports have no System group, and the System pages bounce her", async ({ page }) => {
  await loginAs(page, mailbox("registrar"), "harbour-registrar");
  await page.goto("/admin/reports");
  await expect(page.locator('a[href="/admin/reports/membership-breakdown"]')).toBeVisible();
  await expect(page.getByText("System", { exact: true })).toHaveCount(0);
  for (const path of ["/admin/reports/staff-access", "/admin/reports/activity"]) {
    await page.goto(path);
    await expect(page, path).toHaveURL(/\/admin\/?$/);
  }
  expect((await page.request.get("/api/staff-access")).status()).toBe(403);
  expect((await page.request.get("/api/audit")).status()).toBe(403);
});

test.describe("Events admin", () => {
  test("sees Events and Reports only, and is bounced and refused everywhere else, the People list included", async ({ page }) => {
    await loginAs(page, mailbox("events-admin"), "harbour-events");
    await expect(page).toHaveURL(/\/admin\/events$/);
    const nav = page.locator("header nav");
    await expect(nav.getByRole("link", { name: "Events" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Reports" })).toBeVisible();
    // The whole bar, not just the row: Settings is the cog at its right.
    for (const name of ["People", "Journal", "Emails", "Donations", "Settings"]) await expect(page.locator("header").getByRole("link", { name })).toHaveCount(0);

    for (const path of ["/admin/journal", "/admin", "/admin/duplicates"]) {
      await page.goto(path);
      await expect(page, path).toHaveURL(/\/admin\/events$/);
    }
    // A hidden nav is not the lock: the API refuses too.
    for (const path of ["/api/journal", "/api/donations", "/api/members", "/api/members/map", "/api/members/duplicates", "/api/members/erasure-requests"]) {
      expect((await page.request.get(path)).status(), path).toBe(403);
    }
  });

  test("a member's record draws History only, with no sensitive panel and no route to change it", async ({ page }) => {
    await expectRecordDraws(page, mailbox("events-admin"), "harbour-events", { tabs: ["History"], absent: ["Contact details", "Membership", "Find a therapist"] });
    for (const text of ["Staff notes", "Access level"]) await expect(page.getByText(text, { exact: false })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Payments", level: 2 })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Sign-in", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Filing…" })).toHaveCount(0);
    // No People in its nav, so the record leads back to Events.
    await page.locator("span.mono", { hasText: "Events /" }).getByRole("button", { name: "← back" }).click();
    await expect(page).toHaveURL(/\/admin\/events$/);
  });
});

test("Emails admin reads a member's email preferences, Membership and History, and changes none of them", async ({ page }) => {
  await expectRecordDraws(page, mailbox("emails-admin"), "harbour-emails", { tabs: ["Contact details", "Membership", "History"], absent: ["Find a therapist"], heading: "Email preferences" });
  await expect(page.locator("[data-email-prefs-readonly]")).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  for (const label of ["Telephone", "Address", "Practice email", "Sign-in"]) await expect(page.getByText(label, { exact: true })).toHaveCount(0);

  await page.getByRole("tab", { name: "Membership" }).click();
  for (const label of ["Paid to", "Renews", "Gift Aid", "Joined"]) await expect(page.getByText(label, { exact: true })).toHaveCount(0);
  await expect(page.getByText("Tier", { exact: true }).first()).toBeVisible();
});

test("Conference organiser sees conferences only, and is refused any other event and any person by URL", async ({ page }) => {
  // An event that is NOT a conference, found as the Events admin, who sees them all.
  await loginAs(page, mailbox("events-admin"), "harbour-events");
  const all = ((await (await page.request.get("/api/events")).json()) as { events: { id: string; category: string }[] }).events;
  const other = all.find((e) => e.category !== "conference");
  expect(other, "the seed has an event that is not a conference").toBeTruthy();
  await page.context().clearCookies();

  await loginAs(page, mailbox("conference-organiser"), "harbour-conference");
  const nav = page.locator("header nav");
  await expect(nav.getByRole("link", { name: "Events" })).toBeVisible();
  for (const name of ["People", "Journal", "Emails", "Website", "Settings"]) await expect(page.locator("header").getByRole("link", { name })).toHaveCount(0);

  // Her own record, found through the pickers' lookup, which answers her.
  const me = ((await (await page.request.get("/api/people/lookup?q=conference-organiser@")).json()) as { people: { id: string }[] }).people[0];
  expect(me, "the lookup finds the organiser").toBeTruthy();
  const someone = me!.id;
  for (const path of ["/admin/journal", "/admin", `/admin/people/${someone}`, "/admin/events/settings"]) {
    await page.goto(path);
    await expect(page, path).toHaveURL(/\/admin\/events$/);
  }
  expect((await page.request.get("/api/members")).status()).toBe(403);
  expect((await page.request.get(`/api/members/${someone}`)).status()).toBe(403);

  const mine = ((await (await page.request.get("/api/events")).json()) as { events: { category: string }[] }).events;
  expect(mine.length).toBeGreaterThan(0);
  expect(mine.every((e) => e.category === "conference")).toBe(true);

  await page.goto(`/admin/events/${other!.id}`);
  await expect(page.getByText("You don’t have access to this event.")).toBeVisible();
  expect((await page.request.get(`/api/events/${other!.id}`)).status()).toBe(403);
});

test("Journal admin lands on Journal, reaches no People, and opens the Reports index to its one report", async ({ page }) => {
  await loginAs(page, mailbox("journal-admin"), "harbour-journal");
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/admin\/journal/);
  const nav = page.locator("header nav");
  await expect(nav.getByRole("link", { name: "Journal" })).toBeVisible();
  for (const name of ["People", "Events"]) await expect(nav.getByRole("link", { name })).toHaveCount(0);
  expect((await page.request.get("/api/members")).status()).toBe(403);

  // The bounce is a client-side redirect, so the URL reads /admin/reports until
  // React decides; the index's own heading is what settles it.
  await page.goto("/admin/reports");
  await expect(page.getByRole("heading", { name: "Reports", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/reports$/);
  await expect(page.getByRole("link", { name: "Journal readership" })).toBeVisible();
  await expect(page.locator('a[href="/admin/reports/membership-breakdown"]')).toHaveCount(0);
});

test("Journal admin takes a journal page off the site and puts it back from Journal pages, with no way to move it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAs(page, mailbox("journal-admin"), "harbour-journal");
  await page.goto("/admin/journal/pages");
  const row = page.locator('[data-page-row="journal/about"]');
  await expect(row.getByRole("link", { name: "Edit here" })).toBeVisible();
  await expect(row.getByRole("button", { name: /^Move/ })).toHaveCount(0);
  try {
    await row.getByRole("button", { name: /^Unpublish/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Unpublish", exact: true }).click();
    await expect(row.getByRole("button", { name: /^Publish/ })).toBeVisible();
  } finally {
    // Leave the seeded page as it was found, whatever the assertions above did.
    const res = await page.request.post("/api/website/pages/" + (await (await page.request.get("/api/journal/pages")).json()).pages.find((p: { slug: string }) => p.slug === "journal/about").id + "/publish", { data: { from: "last-published" } });
    expect(res.ok()).toBe(true);
  }
});

test("the Registration officer opens a record from a renewal and sets UKCP registered, and nothing else", async ({ page }) => {
  await loginAs(page, mailbox("registration-officer"), "harbour-officer");
  await expect(page).toHaveURL(/\/admin\/renewals$/);
  expect((await page.request.get("/api/members")).status()).toBe(403);

  const queue = (await (await page.request.get("/api/accreditation/queue")).json()) as { items: { memberId: string; year: number }[] };
  const item = queue.items[0];
  expect(item, "the seed has a renewal awaiting review").toBeDefined();
  await page.goto(`/admin/people/${item!.memberId}/renewals/${item!.year}`);
  await page.locator("span.mono", { hasText: "People / Members" }).getByRole("button").click();
  await expect(page).toHaveURL(new RegExp(`/admin/people/${item!.memberId}$`));
  await expect(page.getByRole("tab", { name: "Contact details" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Find a therapist" })).toHaveCount(0);

  await page.getByRole("tab", { name: "Membership" }).click();
  const field = page.locator("[data-rec-field-label]", { hasText: "UKCP registration" }).locator("..");
  const wasRegistered = (await field.locator(".tag").first().textContent())?.trim().startsWith("Through") ?? false;
  await field.getByRole("button", { name: /^Mark (not )?registered$/ }).click();
  const origin = new URL(page.url()).origin;
  try {
    await expect(field.locator(".tag").first()).toHaveText(wasRegistered ? /^Not / : /^Through/);
  } finally {
    // Put it back, whatever happened above: the dev database is shared.
    const r = await page.request.patch(`/api/members/${item!.memberId}`, { headers: { origin }, data: { ukcpRegistered: wasRegistered } });
    expect(r.status()).toBe(200);
  }
  // One field, and no more: the rest of the record is People-write's.
  const other = await page.request.patch(`/api/members/${item!.memberId}`, { headers: { origin }, data: { ukcpRegistered: wasRegistered, phone: "0" } });
  expect(other.status()).toBe(403);
});

test("the Treasurer lands on Reports, reaches no People, and opens a payer's record with the money and nothing else", async ({ page }) => {
  await loginAs(page, mailbox("treasurer"), "harbour-treasurer");
  await expect(page).toHaveURL(/\/admin\/reports$/);
  await expect(page.locator("header nav").getByRole("link", { name: "People" })).toHaveCount(0);
  expect((await page.request.get("/api/members")).status()).toBe(403);

  const list = (await (await page.request.get("/api/donations")).json()) as { contributions: { id: string; memberId: string | null }[] };
  const paid = list.contributions.find((c) => c.memberId);
  expect(paid, "the seed has a payment by a member").toBeDefined();
  await page.goto(`/admin/donations/${paid!.id}`);
  await page.getByRole("button", { name: "View record →" }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/people/${paid!.memberId}$`));
  await expect(page.getByRole("heading", { name: "History", level: 2 })).toBeVisible();
  for (const name of ["Contact details", "Membership", "Find a therapist"]) await expect(page.getByRole("tab", { name })).toHaveCount(0);
  expect((await page.request.get(`/api/members/${paid!.memberId}/payments`)).status()).toBe(200);
  expect((await page.request.get(`/api/members/${paid!.memberId}/cpd-history`)).status()).toBe(403);
});

test("the newsletter editor lands on Reports, downloads the postal list, and reaches nothing else", async ({ page }) => {
  await loginAs(page, mailbox("circular-editor"), "harbour-circular");
  await expect(page).toHaveURL(/\/admin\/reports$/);
  const nav = page.locator("header nav");
  await expect(nav.getByRole("link", { name: "Reports" })).toBeVisible();
  // The editor manages the Circular's page and its two folders, so Website is hers; nothing else is.
  await expect(nav.getByRole("link", { name: "Website" })).toBeVisible();
  for (const name of ["People", "Emails", "Journal", "Events", "Settings"]) await expect(nav.getByRole("link", { name })).toHaveCount(0);
  await expect(page.getByText(`${NEWSLETTER.name} postal list`, { exact: true })).toBeVisible();
  await expect(page.locator('a[href="/admin/reports/membership-breakdown"]')).toHaveCount(0);

  const file = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download CSV" }).click();
  expect((await file).suggestedFilename()).toMatch(new RegExp(`^${NEWSLETTER_FILE}-postal-list-\\d{4}-\\d{2}-\\d{2}\\.csv$`));

  // The bounce is client-side, so the index's own heading settles it.
  for (const path of ["/admin", "/admin/events", "/admin/settings", "/admin/reports/membership-breakdown"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Reports", exact: true }), path).toBeVisible();
    await expect(page, path).toHaveURL(/\/admin\/reports$/);
  }
  // A hidden nav is not the lock: the API refuses too.
  for (const path of ["/api/members", "/api/members/map", "/api/journal", "/api/donations", "/api/reports/membership-breakdown", "/api/people/lookup?q=example.org"]) {
    expect((await page.request.get(path)).status(), path).toBe(403);
  }
});

test("the Membership secretary follows a record's Payments total to that person's payments, and no further", async ({ page }) => {
  await loginAs(page, mailbox("registrar"), "harbour-registrar");
  // A person with payments, found the way she would: the People list, then the record's own ledger.
  const { members } = (await (await page.request.get("/api/members")).json()) as { members: { id: string; email: string }[] };
  let payer: string | undefined;
  for (const m of [...members].sort((a, b) => a.email.localeCompare(b.email)).slice(0, 40)) {
    const { payments } = (await (await page.request.get(`/api/members/${m.id}/payments`)).json()) as { payments: { status: string }[] };
    // The total links only where something was paid.
    if (payments.some((p) => p.status === "succeeded")) {
      payer = m.id;
      break;
    }
  }
  expect(payer, "the seed has a member with payments").toBeDefined();

  await page.goto(`/admin/people/${payer}`);
  await page.getByRole("link", { name: /All payments →/ }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/donations\\?member=${payer}$`));
  await expect(page.getByRole("heading", { name: "Payments", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "← Back to the record" })).toBeVisible();
  // Read only, and one person: no export, and the person cannot be cleared away.
  await expect(page.getByRole("button", { name: "Export CSV" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /×$/ })).toHaveCount(0);

  // Each payment opens.
  await page.locator("a[data-row]").first().click();
  await expect(page).toHaveURL(/\/admin\/donations\/[0-9a-f-]{36}$/);
  await expect(page.getByText("Payment ref")).toBeVisible();

  // The server is the lock: that person's rows, and never the whole list.
  const own = (await (await page.request.get(`/api/donations?member=${payer}`)).json()) as { contributions: { memberId: string | null }[] };
  expect(own.contributions.length).toBeGreaterThan(0);
  expect(own.contributions.every((c) => c.memberId === payer)).toBe(true);
  expect((await page.request.get("/api/donations")).status()).toBe(403);
  await page.goto("/admin/donations");
  await expect(page).toHaveURL(/\/admin\/?$/);
});
