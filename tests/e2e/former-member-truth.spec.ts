import { expect, test } from "@playwright/test";

import { loginAsLapsedMember, loginAsMember } from "./_auth";

/**
 * A FORMER MEMBER AND A MEMBERS-ONLY RECORDING.
 *
 * 🛑 THE FIXTURE IS THE POINT. `loginAsLapsedMember` is the only seeded login
 * that is signed in and NOT a member: staff pass every gate by role, and
 * `loginAsMember` passes by holding an active membership. The seeded former
 * member is Lena Prior, whose membership ended in 2024.
 *
 * The recordings section is drawn for her (the titles and who each is for), so
 * the gate is in what the page leaves out. The negative is proved by diffing two
 * real responses: the active member's HTML carries the link and the passcode,
 * and hers carries neither.
 */

const MEMBERS_EVENT = "/events/heidegger-in-the-consulting-room";

test("a former member is told what the recordings are, and sent neither link nor passcode", async ({ browser }) => {
  const memberCtx = await browser.newContext();
  const member = await memberCtx.newPage();
  await loginAsMember(member);
  await member.goto(MEMBERS_EVENT);
  const memberHtml = await member.content();
  // The control: both strings ARE in an entitled member's page, so their absence
  // below is a fact about the gate rather than about the fixture.
  expect(memberHtml).toContain("vimeo.com/seed-heidegger-talk");
  expect(memberHtml).toContain("Password: consulting-room");
  await memberCtx.close();

  const lapsedCtx = await browser.newContext();
  const lapsed = await lapsedCtx.newPage();
  await loginAsLapsedMember(lapsed);
  await lapsed.goto(MEMBERS_EVENT);

  const section = lapsed.locator("#recordings");
  await expect(section).toBeVisible();
  await expect(section).toContainText("Talk");
  await expect(section).toContainText("Questions");
  await expect(section.getByText("Available to members")).toHaveCount(2);
  // A members-locked row links to the gate (/membership), never the recording.
  const gateLinks = section.getByRole("link");
  await expect(gateLinks).toHaveCount(2);
  for (const href of await gateLinks.evaluateAll((as) => as.map((a) => a.getAttribute("href")))) {
    expect(href, "a locked row links to the gate, never the recording").toMatch(/^\/membership\?/);
  }

  const lapsedHtml = await lapsed.content();
  expect(lapsedHtml).not.toContain("vimeo.com");
  // The whole passcode line: a bare "consulting-room" is in the event's own slug.
  expect(lapsedHtml).not.toContain("Password: consulting-room");
  await lapsedCtx.close();
});
