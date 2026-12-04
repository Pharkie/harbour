import { createHash, randomBytes } from "node:crypto";

import { expect, test, type Browser, type Page } from "@playwright/test";
import postgres from "postgres";

import { loginAsAdmin } from "./_auth";
import { SEEDED_HOME } from "./_fixtures";

// A member changes their own sign-in email (services/email-change.ts): the save
// sends a link to the new address and changes nothing; the link changes it, but
// only for that member signed in, so a signed-out visit asks them to sign in
// with the address that still works and brings them back.
//
// Its own fixture person, never a seeded login: other specs sign in as those,
// and this one moves the address they sign in with.
//
// 🛑 THE LINK IS ONLY IN THE EMAIL, AND THE GATE SENDS NONE. Only the token's
// SHA-256 is stored, so the spec cannot read it back; it re-keys the row the
// save made to a token of its own, which is the one thing it arranges in the
// database. DATABASE_URL is the server's (the gate sets it per shard).

const OLD = "email.change.fixture@example.org";
const NEW = "email.change.fixture.new@example.org";
const CHOSEN = "chosen-by-the-member-7";

const NOT_DUE_FOR_MONTHS = () => new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/** The fixture, made or put back at the START: a run that died after the
 *  change leaves it on the new address, which the next run moves back. The
 *  seeded login fixtures' address, because Account details refuses a save that
 *  leaves the home address incomplete. */
async function fixture(page: Page, origin: string): Promise<string> {
  const res = await page.request.get(`/api/members?q=${encodeURIComponent("email.change.fixture")}`);
  expect(res.ok(), `finding the fixture: ${res.status()}`).toBe(true);
  const { members = [] } = (await res.json()) as { members?: { id: string; email: string }[] };
  let id = members.find((m) => m.email === OLD || m.email === NEW)?.id;
  const renewalDate = NOT_DUE_FOR_MONTHS();
  if (!id) {
    const made = await page.request.post("/api/members", {
      data: { name: "Imogen Ashworth", email: OLD, tierSlug: "uk-member", status: "active", renewalDate },
      headers: { origin },
    });
    expect(made.ok(), `creating the fixture: ${made.status()}`).toBeTruthy();
    id = ((await made.json()) as { id: string }).id;
  }
  const patch = await page.request.patch(`/api/members/${id}`, { data: { email: OLD, renewalDate, ...SEEDED_HOME }, headers: { origin } });
  expect(patch.ok(), `putting the fixture back on ${OLD}: ${patch.status()} ${await patch.text()}`).toBeTruthy();
  return id;
}

/** A password of the member's own, through the copy-link route staff use. */
async function setPassword(page: Page, browser: Browser, id: string, origin: string): Promise<void> {
  const res = await page.request.post(`/api/members/${id}/password`, { data: { route: "copy" }, headers: { origin } });
  expect(res.ok(), `issuing the fixture's reset link: ${res.status()}`).toBeTruthy();
  const { link } = (await res.json()) as { link: string };
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(link);
  await p.locator('input[name="next"]').fill(CHOSEN);
  await p.locator('input[name="confirm"]').fill(CHOSEN);
  await p.getByRole("button", { name: "Set new password" }).click();
  await p.waitForURL(/\/sign-in/);
  await ctx.close();
}

async function signIn(page: Page, email: string): Promise<void> {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(CHOSEN);
  await page.getByRole("button", { name: "Sign in" }).click();
}

/** Re-key the request the save made to a token this spec knows. */
async function knownToken(memberId: string): Promise<string> {
  const url = process.env.DATABASE_URL;
  expect(url, "DATABASE_URL is the server's database; global setup reads it from .env").toBeTruthy();
  const token = randomBytes(32).toString("base64url");
  const sql = postgres(url!, { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    const rows = await sql`update email_change_requests set id = ${createHash("sha256").update(token).digest("hex")} where member_id = ${memberId} and used_at is null returning id`;
    expect(rows.length, "the save left exactly one request waiting").toBe(1);
  } finally {
    await sql.end({ timeout: 2 });
  }
  return token;
}

test("a new sign-in email takes effect only when the member opens the link, signed in", async ({ page, browser, baseURL }) => {
  const origin = baseURL ?? "";
  await loginAsAdmin(page);
  const id = await fixture(page, origin);
  await setPassword(page, browser, id, origin);

  // The member's own browser: change the address on Account details.
  const memberCtx = await browser.newContext();
  const member = await memberCtx.newPage();
  try {
    await member.goto("/sign-in");
    await signIn(member, OLD);
    await expect(member).toHaveURL(/\/account/);
    await member.goto("/account/details");
    const contact = member.locator("form", { has: member.getByText("Contact & sign-in", { exact: true }) });
    await contact.locator('input[name="email"]').fill(NEW);
    await contact.getByRole("button", { name: "Save details" }).click();
    await member.waitForURL(/\/account\/details\?/);

    await expect(member.locator("[data-email-pending]")).toHaveText(`We’ve sent a link to ${NEW}. Your sign-in email changes when you open it.`);
    await expect(contact.locator('input[name="email"]'), "the old address is still the sign-in email").toHaveValue(OLD);

    // The link, opened somewhere signed out: it asks them to sign in first.
    const token = await knownToken(id);
    const elsewhere = await browser.newContext();
    const link = await elsewhere.newPage();
    try {
      await link.goto(`/confirm-email/${token}`);
      await expect(link.getByRole("heading", { name: "Confirm your new email address" })).toBeVisible();
      await expect(link.getByText(NEW)).toBeVisible();
      await link.locator("[data-email-change]").getByRole("link", { name: "Sign in" }).click();
      // With the address that still works, and back to the link.
      await signIn(link, OLD);
      await link.waitForURL(/\/confirm-email\//);
      await expect(link.getByRole("heading", { name: "Email address changed" })).toBeVisible();
    } finally {
      await elsewhere.close();
    }

    await member.goto("/account/details");
    await expect(member.locator("[data-email-pending]")).toHaveCount(0);
    await expect(contact.locator('input[name="email"]')).toHaveValue(NEW);

    // A spent link changes nothing more.
    const stranger = await browser.newContext();
    const spent = await stranger.newPage();
    await spent.goto(`/confirm-email/${token}`);
    await expect(spent.getByRole("heading", { name: "This link no longer works" })).toBeVisible();
    await stranger.close();
  } finally {
    await memberCtx.close();
    const back = await page.request.patch(`/api/members/${id}`, { data: { email: OLD }, headers: { origin } });
    expect(back.ok(), `putting the fixture back on ${OLD}: ${back.status()}`).toBeTruthy();
  }
});
