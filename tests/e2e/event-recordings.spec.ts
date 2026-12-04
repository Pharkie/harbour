import { expect, test, type Page } from "@playwright/test";
import { adminRows } from "./_rows";
import { mailbox } from "../../src/lib/org";

// Event recordings, end to end: the organiser adds one in the admin, and the
// right people — and only the right people — can watch it on the public site.
//
// The seed (src/db/seed.ts) gives "On the philosophical mood" a PUBLIC recording
// and "Heidegger in the consulting room" two MEMBERS ones, so a signed-out
// visitor's view is available without this spec arranging anything.

const PUBLIC_EVENT = "/events/on-the-philosophical-mood";
const MEMBERS_EVENT = "/events/heidegger-in-the-consulting-room";

/**
 * Sign in as the EVENTS admin, not the superadmin — the role that actually does
 * this job.
 */
const loginAsEventsAdmin = async (page: Page) => {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(mailbox("events-admin"));
  await page.getByLabel("Password").fill("harbour-events");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/sign-in"));
  await page.goto("/admin");
  await page.waitForURL("**/admin**");
};

const openEventInAdmin = async (page: Page, filter: string) => {
  await page.goto("/admin/events");
  const rows = adminRows(page, "events");
  // Wait for the list before filtering — the admin is a client-rendered island,
  // and typing into a box whose rows have not arrived filters nothing.
  await expect(rows.first()).toBeVisible();
  // Recordings belong to events that have happened, and the list opens on
  // Upcoming — so the tab is part of getting there, not a detail.
  await page.getByRole("tab", { name: /^Past/ }).click();
  await page.getByPlaceholder(/Filter by title or location/i).fill(filter);
  await expect(rows.first()).toBeVisible();
  await rows.first().click();
  await expect(page).toHaveURL(/\/admin\/events\/[0-9a-f-]{36}$/);
  // The record pulls the member list for its organiser picker before it renders,
  // and the seed holds 700 people, so this is slower than the suite's default
  // expect timeout.
  //
  // The ready signal is the TAB STRIP. Recordings is a section on Details that
  // appears only once the event has ended (§112), which is why this helper
  // filters the Past tab.
  await expect(page.getByRole("tab", { name: "Details" })).toBeVisible({ timeout: 20_000 });
};

test.describe("signed out", () => {
  test("sees the members-only recordings named and locked, linking to the gate", async ({ page }) => {
    // The event's own description reads "Recording available to members", so a
    // recording the visitor may not watch is shown and marked, never silently
    // absent: an absent section would contradict the page's own promise.
    await page.goto(MEMBERS_EVENT);
    await expect(page.getByRole("heading", { name: "Heidegger in the consulting room" })).toBeVisible();
    const section = page.locator("#recordings");
    await expect(section).toBeVisible();
    await expect(section).toContainText("Talk");
    await expect(section).toContainText("Questions");
    await expect(section.getByText("Available to members").first()).toBeVisible();
    // Nothing playable reached the page.
    const html = await page.content();
    expect(html).not.toContain("vimeo.com");
    expect(html).not.toContain("Password: consulting-room"); // the passcode on the Q&A
    // Visible, marked and actionable, as on the HC archive's gated rows: the
    // href is memberGateHref's, so this page cannot drift from the archive or
    // the journal. A members-locked row links to the GATE, never to the
    // recording, whose url is structurally absent from the locked type.
    const lockedLinks = section.getByRole("link");
    await expect(lockedLinks).toHaveCount(2); // Talk + Questions, both members-locked
    for (const href of await lockedLinks.evaluateAll((as) => as.map((a) => a.getAttribute("href")))) {
      expect(href, "a locked row's link goes to the gate, never the recording").toMatch(/^\/(sign-in|membership)\?/);
      expect(href).toContain("reason=members-only");
    }
  });

  test("the archive lists only what it may show", async ({ page }) => {
    await page.goto("/events/recordings");
    await expect(page.getByRole("heading", { name: "Recordings", level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: /^Full session/ })).toBeVisible();
    expect(await page.content()).not.toContain("Questions");
  });

  test("the chip counts the locked rows, and a visitor sees the public recording", async ({ page }) => {
    await page.goto(MEMBERS_EVENT);
    const tags = page.locator("h1").locator("xpath=preceding-sibling::div[1]");
    await expect(tags).toContainText("Past event");
    await expect(tags).toContainText("2 recordings"); // Talk + Questions, both locked

    await page.goto(PUBLIC_EVENT);
    const watch = page.getByRole("link", { name: /^Full session/ });
    await expect(watch).toHaveAttribute("href", /youtube\.com/);
    // The host, so a reader knows where the link goes.
    await expect(page.getByText("youtube.com", { exact: true })).toBeVisible();
  });
});

test.describe("staff", () => {
  test.beforeEach(async ({ page }) => loginAsEventsAdmin(page));

  test("before the event ends, Add a recording… on the field opens the new recording's form in one click", async ({ page }) => {
    await page.goto("/admin/events");
    const rows = adminRows(page, "events");
    await expect(rows.first()).toBeVisible();
    await page.getByPlaceholder(/Filter by title or location/i).fill("Postmodern Playfulness");
    await rows.first().click();
    await expect(page.getByRole("tab", { name: "Details" })).toBeVisible({ timeout: 20_000 });
    // Upcoming, so the section is not drawn until the field's act asks for it.
    await expect(page.locator("#recordings")).toHaveCount(0);
    await page.getByRole("button", { name: "Add a recording…" }).click();
    // The form itself, its first field ready to type in: not a second button
    // to press first.
    await expect(page.locator("#recordings").getByLabel("New recording label")).toBeFocused();
    await expect(page.locator("#recordings").getByRole("button", { name: "Add a recording", exact: true })).toHaveCount(0);
  });

  test("adds a recording from the keyboard, and it reaches the public page", async ({ page, browser, baseURL }) => {
    // An admin load, a second browser context and two public pages — a long
    // test by design, since the point is the whole round trip. Said here rather
    // than by raising the suite's 25s, per the note in playwright.config.ts.
    test.setTimeout(90_000);
    const stamp = Date.now();
    const label = `E2E keyboard recording ${stamp}`;
    const url = "https://media.example.org/e2e-recording";
    const passcode = `Passcode: e2e-${stamp}`;
    let recordingId: string | null = null;

    await openEventInAdmin(page, "philosophical mood");
    const eventId = new URL(page.url()).pathname.split("/").pop()!;
    try {
      // Driven entirely from the keyboard, per docs/keyboard.md: focus the
      // button, Enter opens the form, the first field takes focus by itself,
      // Enter on the button saves.
      await page.getByRole("button", { name: "Add a recording" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByLabel("New recording label")).toBeFocused();
      await page.keyboard.type(label);

      const who = page.getByLabel("Who can watch the new recording");
      await expect(who).toHaveValue("members");
      await who.selectOption("public");
      await page.getByLabel("New recording link").fill(url);
      await page.getByLabel("New recording passcode or access note").fill(passcode);

      await page.getByRole("button", { name: "Add recording", exact: true }).focus();
      const [created] = await Promise.all([
        page.waitForResponse((r) => r.url().includes("/recordings") && r.request().method() === "POST"),
        page.keyboard.press("Enter"),
      ]);
      recordingId = ((await created.json()) as { recording?: { id: string } }).recording?.id ?? null;
      expect(recordingId).toBeTruthy();

      // Read back OFF THE SERVER rather than off React state.
      const saved = await (await page.request.get(`/api/events/${eventId}/recordings`)).json();
      expect(saved.recordings).toContainEqual(expect.objectContaining({ id: recordingId, label, url, visibility: "public", accessNote: passcode }));

      // And a signed-out visitor can now watch it, passcode and all.
      const anon = await (await browser.newContext()).newPage();
      await anon.goto(PUBLIC_EVENT);
      await expect(anon.getByRole("link", { name: new RegExp(`^${label}`) })).toBeVisible();
      await expect(anon.getByText(passcode)).toBeVisible();
      await anon.goto("/events/recordings");
      await expect(anon.getByRole("link", { name: new RegExp(`^${label}`) })).toBeVisible();
      await anon.context().close();
    } finally {
      // The dev database is shared with every other spec — put it back. The
      // explicit Origin is Astro's CSRF check: a bodyless request carries no
      // content-type, which the middleware treats as form-like.
      if (recordingId) {
        const gone = await page.request.delete(`/api/events/${eventId}/recordings/${recordingId}`, { headers: { origin: baseURL ?? "" } });
        expect(gone.ok()).toBe(true);
      }
    }
  });
});
