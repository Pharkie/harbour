import { expect, test, type Browser, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";
import { setFreeFirstYear } from "./_free-year-switch";
import { mailbox } from "../../src/lib/org";

/**
 * JOINING ON A FREE FIRST YEAR: a stranger applies from /join, confirms their
 * address, the office approves, and only then is anything open.
 *
 * The rest of the feature is pinned below the browser: the application written
 * as a pending, undated row; the refusals (an unconfirmed address, a paid or
 * erased row, an archived tier, a second year); the decline and its reason; the
 * year starting on approval; the year-one email; the offer switched off
 * (free-first-year.integration, free-first-year-live.integration). What the
 * account card says about the offer is account-summary.integration.
 *
 * 🛑 THE OFFER IS OFF IN THE SEED, so this file switches the Student tier's on
 * for its own run, at the START (a run killed mid-file never reaches a
 * `finally`), and `afterAll` puts it back: left on, it hands the next spec a
 * Society giving a year away.
 */
test.beforeAll(async ({ browser }) => setFreeFirstYear(browser, true));
test.afterAll(async ({ browser }) => setFreeFirstYear(browser, false));

const COURSE = "MA Existential Psychotherapy";
const INSTITUTION = "St Aidan's Institute of Psychotherapy";
const REGISTRY = "registry@example.org";
const PROBE_EMAIL = "probe-free-approved@example.org";

/**
 * Erase the probe applicant, at the start AND in a `finally`, asserted. The
 * address is fixed, so a leftover meets `email_taken` on the next run; and an
 * approved probe is an ACTIVE Student member who would otherwise sit in the
 * People counts and every Student-tier report for the rest of the run. Erase
 * rather than archive: an archived record still holds the address.
 */
async function sweepProbe(browser: Browser): Promise<void> {
  const ctx = await browser.newContext();
  const admin = await ctx.newPage();
  try {
    await loginAsAdmin(admin);
    const list = await admin.request.get("/api/members");
    expect(list.ok(), "the People list must be readable to sweep").toBe(true);
    const { members } = (await list.json()) as { members: { id: string; email: string; first: string; last: string }[] };
    const found = members.find((m) => m.email === PROBE_EMAIL);
    if (!found) return;
    // Erasure refuses a live membership, and an approved probe holds one.
    const lapsed = await admin.request.patch(`/api/members/${found.id}`, { data: { storedStatus: "lapsed" } });
    expect(lapsed.ok(), `the leftover ${PROBE_EMAIL}'s membership must be lapsed before erasing`).toBe(true);
    const gone = await admin.request.post(`/api/members/${found.id}/filing`, {
      data: { action: "erase", typedName: `${found.first} ${found.last}` },
    });
    expect(gone.ok(), `the leftover ${PROBE_EMAIL} must actually be erased`).toBe(true);
  } finally {
    await ctx.close();
  }
}

/** The membership secretary opens the applicant the way the office does: the
 *  queue facet, the record, Review. */
async function openReview(staff: Page): Promise<void> {
  await staff.goto("/sign-in");
  await staff.getByLabel("Email").fill(mailbox("registrar"));
  await staff.getByLabel("Password").fill("harbour-registrar");
  await staff.getByRole("button", { name: "Sign in" }).click();
  await staff.waitForURL((u) => !u.pathname.startsWith("/sign-in"));
  await staff.goto("/admin");
  await staff.waitForURL("**/admin");
  await expect(staff.getByRole("heading", { name: /people|members/i }).first()).toBeVisible({ timeout: 20000 });

  await staff.getByRole("group", { name: "Applications" }).getByRole("checkbox", { name: /Awaiting approval/ }).check();
  const row = staff.locator("[data-row]", { hasText: "Probe Approved" }).first();
  await expect(row, "the queue facet should list this applicant").toBeVisible({ timeout: 20000 });
  await row.click();
  await staff.waitForURL(/\/people\/[0-9a-f-]+$/);

  await staff.getByRole("tab", { name: "Membership" }).click();
  await staff.getByRole("link", { name: "Review…" }).click();
  await staff.waitForURL("**/approve");
  await expect(staff.getByRole("heading", { name: "Approve this Student member?" })).toBeVisible();
  await expect(staff.getByText(COURSE)).toBeVisible();
  await expect(staff.getByText(INSTITUTION).first()).toBeVisible();
  await expect(staff.getByRole("link", { name: REGISTRY })).toHaveAttribute("href", `mailto:${REGISTRY}`);
}

test("a student applies for a free first year, confirms their address, is approved, and only then is a member", async ({ page, browser }) => {
  test.setTimeout(60_000);
  await sweepProbe(browser);
  try {
    // The join form asks for the course and no payment.
    await page.goto("/join?tier=student");
    await expect(page.getByText("for your first year", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /Continue to payment/ })).toHaveCount(0);

    await page.getByRole("textbox", { name: "First name" }).fill("Probe");
    await page.getByRole("textbox", { name: "Last name" }).fill("Approved");
    await page.getByRole("textbox", { name: "Email", exact: true }).fill(PROBE_EMAIL);
    await page.getByLabel("Password").fill("correct horse battery staple");
    await page.getByRole("textbox", { name: "Course", exact: true }).fill(COURSE);
    await page.getByRole("textbox", { name: "Institution", exact: true }).fill(INSTITUTION);
    await page.getByRole("textbox", { name: "Registry email (we may write to confirm)" }).fill(REGISTRY);
    await page.getByRole("button", { name: "Apply for a free first year" }).click();

    // Sending is unconfigured here, so the page prints the confirmation link.
    await page.waitForURL("**/join/check-your-email*");
    await page.getByRole("link", { name: "Confirm my email address" }).click();
    await page.getByRole("button", { name: "Confirm my email address" }).click();
    await page.waitForURL("**/account?verified=1");
    await expect(page.getByText("Thank you, your address is confirmed.")).toBeVisible();

    // Nothing is open yet: the membership waits on the office, which every gate
    // on the site refuses.
    await expect(page.getByText("Awaiting approval").first()).toBeVisible();
    await expect(page.getByText("Free year ends", { exact: true })).toHaveCount(0);

    const office = await browser.newContext();
    const staff = await office.newPage();
    try {
      await openReview(staff);
      await expect(staff.getByText("Confirmed", { exact: true })).toBeVisible();
      await staff.getByRole("button", { name: "Approve", exact: true }).click();
      await staff.waitForURL(/\/people\/[0-9a-f-]+$/);
    } finally {
      await office.close();
    }

    await page.goto("/account");
    await expect(page.getByText("Free year ends", { exact: true })).toBeVisible();
    await expect(page.getByText("Student member").first()).toBeVisible();
    await expect(page.getByText(/The office emails you when it starts/)).toHaveCount(0);
  } finally {
    await sweepProbe(browser);
  }
});
