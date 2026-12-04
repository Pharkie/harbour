import { expect, test, type Locator, type Page } from "@playwright/test";

import { SEEDED_ADMIN_EMAIL, loginAsAdmin } from "./_auth";
import { withDb } from "./_db.js";
// From lib/, not the service: pure date arithmetic, and importing the service
// would open a database connection inside the Playwright process.
import { submittableRegistrationYear } from "../../src/lib/registration-cycle";

// The annual UKCP registration renewal, walked by a registrant to the end. The
// seeded admin is a UKCP registrant and a member, so it renews its OWN /account
// record. The refusals (a non-registrant cannot start one, an incomplete one
// cannot be submitted, a draft is deleted only by typing the word) are pinned in
// accreditation-gates.integration and accreditation-delete-draft.integration.

const ADMIN_EMAIL = SEEDED_ADMIN_EMAIL;

// The cycle being renewed for: the one that has finished. Derived, so it follows
// the calendar each June.
const FINISHED = submittableRegistrationYear("june");

/** Typed out rather than imported from src/lib/payment-refusal.ts: a spec that
 *  imports the string it checks passes whatever the string says. */
const PAYMENT_REFUSAL = "Payment could not be started. Nothing has been taken; please try again in a few minutes.";

// The renewal is a seven-step wizard of tabs; each section lives in its own panel.
async function openTab(page: Page, name: string): Promise<void> {
  await page.getByRole("tab", { name, exact: true }).click();
}

// Sections auto-save: a field POSTs on blur or on a choice. These perform one
// edit and wait for its save, so each field is stored before the next action.
const savePost = (page: Page) =>
  page.waitForResponse((r) => r.url().includes("/api/account/accreditation") && r.request().method() === "POST");

async function autoSaveFill(page: Page, selector: string, value: string): Promise<void> {
  const field = page.locator(selector);
  await Promise.all([savePost(page), (async () => { await field.fill(value); await field.blur(); })()]);
}

async function autoSaveClick(page: Page, locator: Locator): Promise<void> {
  await Promise.all([savePost(page), locator.click()]);
}

// The upload and "add" forms are full-page POSTs that redirect and reload. Await
// the POST and the reload, so the next openTab() runs on the settled page.
// `action` is a unique substring of the form's POST URL: the CPD "/evidence"
// endpoint and the insurance "/insurance-evidence" one need the full path.
async function submitAndSettle(page: Page, action: string, trigger: () => Promise<void>): Promise<void> {
  const posted = page.waitForResponse((r) => r.url().includes(action) && r.request().method() === "POST");
  await trigger();
  await posted;
  await page.waitForLoadState("load");
}

/**
 * Remove the admin's own FINISHED renewal, in whatever state a run left it.
 *
 * 🛑 THROUGH THE DATABASE, BECAUSE THE APP CANNOT DO IT. A member deletes only a
 * DRAFT (`deleteOwnAccreditation`), and this test ends on a submitted renewal,
 * so it is made fresh at the start, where the precondition has to be, and
 * removed in a `finally`. The seed holds no renewal for the admin, so "none" is
 * the seeded state; its CPD, supervision and review rows go with it, ON DELETE
 * CASCADE. Any fee row the submit raised is removed with it, as
 * payments/accreditation-fee.spec.ts does.
 */
async function removeFinishedRenewal(): Promise<void> {
  await withDb(async (sql) => {
    // The finished year is an ANNUAL renewal here: no first registration date,
    // as seeded. account-reaccreditation.spec.ts sets one and puts it back; a
    // run of it that died before its `finally` must not turn this into a
    // five-year.
    await sql`update members set ukcp_first_registered = null where lower(email) = ${ADMIN_EMAIL}`;
    const subs = await sql<{ id: string }[]>`
      select s.id from accreditation_submissions s join members m on m.id = s.member_id
      where lower(m.email) = ${ADMIN_EMAIL} and s.year = ${FINISHED}`;
    for (const { id } of subs) {
      await sql`delete from contributions where type = 'registration_fee' and metadata->>'submissionId' = ${id}`;
      await sql`delete from accreditation_submissions where id = ${id}`;
    }
  });
}

// A complete renewal (all six steps) unlocks Review & submit, whose button pays
// the fee; with nothing owed it submits, locking the form read-only, under
// review. The renewal starts from nothing, so every
// step is filled and every upload made.
test("a registrant completes the renewal, submits it, and it locks under review", async ({ page }) => {
  test.setTimeout(90_000);
  await removeFinishedRenewal();
  try {
    await loginAsAdmin(page);

    await page.goto(`/account/accreditation?year=${FINISHED}`);
    const start = page.getByRole("button", { name: "Start renewal" });
    await expect(start, `with no ${FINISHED} renewal on file, the page offers to start one`).toBeVisible();
    await start.click();
    await expect(page.locator("[data-wizard]"), "the renewal is open for editing").toHaveCount(1);

    const pdf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF", "utf8");

    // Step 1 asks nothing it must have: the details are the profile's, and the
    // first registration date is the UKCP register's, which the form never asks.
    await openTab(page, "Your details");
    await expect(page.locator('input[name="ukcpFirstRegistered"]'), "the form does not ask the first registration date").toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Your details", exact: true }).locator("span").first(), "Your details is done from the start").toHaveClass(/bg-good/);

    // Step 2: every declaration actively answered. The radios are visually hidden,
    // so their labels are clicked; a new renewal answers none of them.
    await openTab(page, "Declarations");
    for (const name of ["declComplaints", "declDisciplined", "declCriminal", "declSuspended"]) {
      await expect(page.locator(`input[name="${name}"]:checked`), `${name} starts unanswered`).toHaveCount(0);
      await autoSaveClick(page, page.locator(`label:has(input[name="${name}"][value="no"])`));
    }

    // Step 3: insurance and its certificate.
    await openTab(page, "Insurance");
    await autoSaveFill(page, 'input[name="insuranceProvider"]', "Howden Professional");
    await autoSaveFill(page, 'input[name="insurancePolicyNo"]', "PII-2013");
    await autoSaveFill(page, 'input[name="insuranceExpiry"]', "2030-12-31");
    const certUpload = page.locator('form[action="/api/account/accreditation/insurance-evidence"]:has(input[type="file"])');
    await expect(certUpload, "with no certificate on file, the step offers to attach one").toHaveCount(1);
    await submitAndSettle(page, "/insurance-evidence", async () => {
      await certUpload.locator('input[type="file"]').setInputFiles({ name: "insurance.pdf", mimeType: "application/pdf", buffer: pdf });
      await certUpload.getByRole("button", { name: "Attach certificate" }).click();
    });
    await openTab(page, "Insurance");
    await expect(page.getByRole("link", { name: /insurance\.pdf/ })).toBeVisible();

    // Step 4: client hours. Under UKCP's 50 the step stays open and says why;
    // under the Society's 160 it is done, with a warning. Both follow the auto-save.
    await openTab(page, "Hours");
    const hoursStatus = page.locator("[data-hours-status]");
    const hoursStep = page.getByRole("tab", { name: "Hours", exact: true }).locator("span").first();
    await autoSaveFill(page, 'input[name="privateClientHours"]', "30");
    await expect(hoursStatus).toHaveAttribute("data-level", "block");
    await expect(hoursStatus.locator('a[href="/contact"]'), "the block sends the member to the Registration Officer").toBeVisible();
    await expect(hoursStep, "under 50 hours the step is not done").not.toHaveClass(/bg-good/);
    await autoSaveFill(page, 'input[name="privateClientHours"]', "120");
    await expect(hoursStatus).toHaveAttribute("data-level", "warn");
    await expect(hoursStep, "50 hours or more completes the step").toHaveClass(/bg-good/);

    // Step 5: a supervisor, confirmed by an uploaded letter (email is dormant here).
    await openTab(page, "Supervision");
    await submitAndSettle(page, "/api/account/accreditation", async () => {
      await page.locator('input[name="supervisorName"]').fill("Dr E2E Supervisor");
      await page.getByRole("button", { name: "Add supervisor" }).click();
    });
    await openTab(page, "Supervision");
    const supConfirm = page.locator('form[action="/api/account/accreditation/supervision-confirmation"]:has(input[type="file"])');
    await expect(supConfirm, "the new supervisor is unconfirmed, so the step offers to upload a letter").toHaveCount(1);
    await submitAndSettle(page, "/supervision-confirmation", async () => {
      await supConfirm.locator('input[type="file"]').setInputFiles({ name: "supervisor-letter.pdf", mimeType: "application/pdf", buffer: pdf });
      await supConfirm.getByRole("button", { name: "Upload confirmation" }).click();
    });
    await openTab(page, "Supervision");
    const card = page.locator("div.rounded.border.p-4", { has: page.locator('input[name="supervisorName"][value="Dr E2E Supervisor"]') }).last();
    const status = card.locator("[data-supervision-status]");
    await expect(status.getByText(/written confirmation on file/)).toBeVisible();

    // A pause mid-edit is not a change: the hours save when the member leaves the
    // box, so typing on the way back to the confirmed figure neither saves nor
    // un-confirms the supervisor (which would ask them again and drop the letter).
    const hours = card.locator('input[name="totalHours"]');
    const confirmedHours = await hours.inputValue();
    // Counted as the request LEAVES, not as its response lands, so a save the
    // pause set off is seen the moment it is sent.
    let saves = 0;
    const countSave = (r: { url(): string; method(): string }) => {
      if (r.url().includes("/api/account/accreditation") && r.method() === "POST") saves++;
    };
    page.on("request", countSave);
    // After a save the page re-reads itself and replaces each supervisor's status
    // in place. The status on screen now is marked, so the check below waits for
    // the re-read one rather than passing on the status the save started from.
    await status.locator(".tag").evaluate((el) => el.setAttribute("data-before-save", ""));
    await hours.selectText();
    await page.keyboard.type(`${confirmedHours}5`);
    // A negative, so a wait rather than a condition: past the page's 800 ms
    // typing debounce (accreditation.astro, `schedule(800)`), which is when a
    // save on a pause would leave.
    await page.waitForTimeout(1_000);
    expect(saves, "nothing saves while the member is still in the hours box").toBe(0);
    await page.keyboard.press("Backspace");
    await Promise.all([savePost(page), hours.blur()]);
    page.off("request", countSave);
    await expect(status.locator("[data-before-save]"), "the page has re-read the supervisor's status").toHaveCount(0);
    await expect(hours).toHaveValue(confirmedHours);
    await expect(status.getByText(/written confirmation on file/)).toBeVisible();

    // Step 6: 25h of CPD with evidence.
    await openTab(page, "CPD");
    await submitAndSettle(page, "/api/account/accreditation", async () => {
      await page.locator('select[name="activityType"]').selectOption("1");
      await page.locator('form:has(input[value="add-cpd"]) input[name="hours"]').fill("25");
      await page.getByRole("button", { name: "Add activity" }).click();
    });
    await openTab(page, "CPD");
    const cpdUpload = page.locator('form[action="/api/account/accreditation/evidence"]:has(input[type="file"])');
    await expect(cpdUpload, "the new activity has no evidence, so the step offers to attach it").toHaveCount(1);
    await submitAndSettle(page, "/api/account/accreditation/evidence", async () => {
      await cpdUpload.locator('input[type="file"]').setInputFiles({ name: "certificate.pdf", mimeType: "application/pdf", buffer: pdf });
      await cpdUpload.getByRole("button", { name: "Attach evidence" }).click();
    });
    await openTab(page, "CPD");
    await expect(page.getByRole("tab", { name: "CPD" }).locator("span").first(), "the CPD step reads as met").toHaveClass(/bg-good/);

    // The attached evidence is served back as the file it was.
    const href = await page.getByRole("link", { name: /📎/ }).first().getAttribute("href");
    const file = await page.request.get(href ?? "");
    expect(file.ok()).toBeTruthy();
    expect(file.headers()["content-type"]).toContain("application/pdf");

    // All six steps in order: Review & submit unlocks.
    const reviewTab = page.getByRole("tab", { name: "Review & submit", exact: true });
    await expect(reviewTab).not.toHaveAttribute("aria-disabled", "true", { timeout: 20_000 });
    await reviewTab.click();
    // Pay first, then submit: the button pays the fee, and only the payment
    // submits. This server has no Stripe, so the payment cannot start, and
    // the renewal stays the draft it was.
    const pay = page.getByRole("button", { name: "Pay the £55 fee" });
    await expect(pay).toBeEnabled();
    await page.locator('form:has(input[value="submit"]) input[type="checkbox"]').check();
    await pay.click();
    await expect(page.getByText(PAYMENT_REFUSAL)).toBeVisible();
    await expect(page.getByText(/● Draft/), "nothing submitted without a payment").toBeVisible();

    // With the fee recorded as paid (the office's mark-paid, standing in for
    // the payment, whose settlement ukcp-pay-first.integration drives), nothing
    // is owed: the button submits.
    await withDb((sql) => sql`
      update accreditation_submissions set fee_paid = true, fee_paid_at = now()
      where year = ${FINISHED} and member_id = (select id from members where lower(email) = ${ADMIN_EMAIL})`);
    await page.goto(`/account/accreditation?year=${FINISHED}`);
    await page.getByRole("tab", { name: "Review & submit", exact: true }).click();
    const submit = page.getByRole("button", { name: "Submit for review" });
    await page.locator('form:has(input[value="submit"]) input[type="checkbox"]').check();
    await submit.click();

    await expect(page.getByText(/● Submitted: under review/)).toBeVisible();
    await expect(page.getByRole("button", { name: /Pay the|Submit for review/ })).toHaveCount(0);
  } finally {
    await removeFinishedRenewal();
  }
});
