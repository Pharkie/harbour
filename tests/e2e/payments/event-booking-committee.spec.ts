import { expect, test } from "@playwright/test";

import { loginAsAdmin, loginAsMember } from "../_auth";
import { mailbox } from "../../../src/lib/org";

// THE COMMITTEE COMP, AS A COMMITTEE MEMBER ACTUALLY SEES IT.
//
// One free place per event for the Executive Committee, and how far that
// reaches is a SETTING — Events → Event settings → Booking — defaulting to
// "All events except conferences" until the committee chooses.
// The service decides the money and the integration suite pins both scopes;
// what only a browser can show is the BOOKING PANEL agreeing with it, because
// the panel computes the comp a second time (pages/events/[slug].astro →
// `freePlace`) and a panel that promises a £0 checkout will not honour is worse
// than one that never offered it.
//
// 🛑 AND IT ARRANGES ITS OWN COMMITTEE. Seed.ts links the exec appointments to
// whichever synthetic members it generated, so their emails move whenever the
// fixtures do — there is no ExCo login to sign in as. So: make a position of
// this spec's own, appoint the one member whose email is fixed, and delete the
// position afterwards. Deleting it cascades the appointment (the FK is ON
// DELETE cascade), so the seeded committee is never touched.

const WEBINAR = "/events/postmodern-playfulness"; // category `webinar`, Member £12
const CONFERENCE = "/events/annual-conference-2026"; // category `conference`, Member £65
const MEMBER_EMAIL = mailbox("student"); // loginAsMember's fixture
const COMP_LINE = "Committee: your place is free";

test("the committee comp shows on a webinar and not on the conference", async ({ page, browser }) => {
  // Two sign-ins, a bundle apiece, on a dev server no other spec has warmed.
  test.setTimeout(120_000);

  await loginAsAdmin(page);

  const list = (await (await page.request.get("/api/members")).json()) as { members: { id: string; email: string }[] };
  const memberId = list.members.find((m) => m.email === MEMBER_EMAIL)?.id;
  expect(memberId, `${MEMBER_EMAIL} must be in the seed — loginAsMember signs in as them`).toBeTruthy();

  const created = await page.request.post("/api/committee", { data: { title: `E2E ticket comp ${Date.now()}`, grouping: "exec" } });
  expect(created.ok(), "create an exec position").toBeTruthy();
  const positionId = ((await created.json()) as { id: string }).id;

  try {
    const appointed = await page.request.post(`/api/committee/positions/${positionId}/appointments`, { data: { memberId } });
    expect(appointed.ok(), "appoint the member to it").toBeTruthy();

    const context = await browser.newContext();
    const member = await context.newPage();
    try {
      await loginAsMember(member);

      // ── The webinar: the comp, unchanged ──────────────────────────────────
      await member.goto(WEBINAR);
      await expect(member.getByText(COMP_LINE), "a committee member's own place at a webinar is free").toBeVisible();
      await expect(member.getByRole("button", { name: "Register · free" })).toBeVisible();

      // ── The conference: the member rate, and no note about it ─────────────
      await member.goto(CONFERENCE);
      // 🛑 THE ABSENCE IS HALF THE RULE. No helper text explaining that the
      // committee pays at the conference — the ladder simply shows the price,
      // and the line that would have said otherwise is gone because it is not
      // true (docs/copy-style.md: if a control needs a sentence under it, fix
      // the control).
      await expect(member.getByText(COMP_LINE), "no comp at the conference, and nothing said about it").toHaveCount(0);
      // £65: the Member tier, which is what a paid-up member is entitled to.
      await expect(member.getByRole("button", { name: "Book · £65" })).toBeVisible();
      // And not by some other wording — a comp creeping back must go red here
      // rather than pass by moving the £0 to a locator nobody is watching.
      await expect(member.getByRole("button", { name: /free/i })).toHaveCount(0);

      // ── The committee's other possible answer ─────────────────────────────
      // 🛑 THE SETTING HAS TO REACH THE PANEL, not just `bookEvent`. This is the
      // half a service test cannot cover: the page resolves `freePlace` itself,
      // so a switch wired only into the service would leave a committee member
      // looking at £65 and being charged nothing (or the reverse).
      const flipped = await page.request.patch("/api/settings", { data: { events: { committeeTicketScope: "all_events" } } });
      expect(flipped.ok(), "set the comp to reach all events").toBeTruthy();

      await member.goto(CONFERENCE);
      await expect(member.getByText(COMP_LINE), "set to “all events”, the conference comp is back").toBeVisible();
      await expect(member.getByRole("button", { name: "Register · free" })).toBeVisible();
    } finally {
      await context.close();
    }
  } finally {
    // 🛑 PUT THE SETTING BACK BEFORE THE POSITION. It is global, shared and read
    // by every later spec's event page — leaving it flipped would silently
    // change what the rest of the suite is testing (and the dev database the
    // next session opens).
    const restored = await page.request.patch("/api/settings", { data: { events: { committeeTicketScope: "except_conferences" } } });
    expect(restored.ok(), "the comp scope is put back to the default").toBeTruthy();
    // 🛑 `data: {}` so the request carries a JSON content-type. A bodyless
    // DELETE has none, which the CSRF check in middleware.ts reads as form-like
    // and refuses with 403 — leaving this spec's position on the committee for
    // every later run.
    const removed = await page.request.delete(`/api/committee/positions/${positionId}`, { data: {} });
    expect(removed.ok(), "the spec's own position is removed again").toBeTruthy();
  }
});

test("the scope is a control on the Events settings page, at its default", async ({ page }) => {
  // The switch has to be findable by the person who will flip it when the
  // committee answers — one cog, inside the section it belongs to
  // (docs/harbour-ia.md), not in central Settings.
  await loginAsAdmin(page);
  await page.goto("/admin/events/settings");

  const scope = page.getByLabel("Committee members’ free ticket applies to");
  await expect(scope).toBeVisible();
  await expect(scope.locator("option")).toHaveText(["All events", "All events except conferences", "No events"]);
  // 🛑 THE DEFAULT IS THE DECISION SHIPPING, so it is asserted on the screen and
  // not only in the constant: this is what the office sees when they first open
  // the page, and what is in force until the committee says otherwise.
  await expect(scope).toHaveValue("except_conferences");
});
