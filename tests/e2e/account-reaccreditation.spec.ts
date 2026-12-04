import { expect, test, type Locator, type Page } from "@playwright/test";

import { SEEDED_ADMIN_EMAIL, loginAsAdmin } from "./_auth";
import { withDb } from "./_db.js";
// From lib/, not the service: pure date arithmetic, and importing the service
// would open a database connection inside the Playwright process.
import { isFiveYearYear, submittableRegistrationYear } from "../../src/lib/registration-cycle";

// The five-year re-accreditation, walked by a registrant from start to submit
// (docs/ukcp-reaccreditation.md, "What the member does"). The seeded admin is a
// UKCP registrant and a member with no first registration date; this spec gives
// them one that makes the finished year a five-year year, and puts it back.
// The checks the service enforces are pinned in ukcp-five-year.integration.

const ADMIN_EMAIL = SEEDED_ADMIN_EMAIL;

// The year being re-accredited: the finished one, in the June round.
const FINISHED = submittableRegistrationYear("june");
// First registered five years before it: year 1 is FINISHED - 4, so FINISHED is
// the first five-year (from 2017 on, which every year this runs in is).
const FIRST_REGISTERED = `${FINISHED - 5}-06-01`;

/** Typed out rather than imported from src/lib/payment-refusal.ts: a spec that
 *  imports the string it checks passes whatever the string says. */
const PAYMENT_REFUSAL = "Payment could not be started. Nothing has been taken; please try again in a few minutes.";

async function openTab(page: Page, name: string): Promise<void> {
  await page.getByRole("tab", { name, exact: true }).click();
}

const stepDone = (page: Page, name: string) => page.getByRole("tab", { name, exact: true }).locator("span").first();

// Sections auto-save: a field POSTs on blur or on a choice. These perform one
// edit and wait for its save, so each field is stored before the next action.
const savePost = (page: Page) =>
  page.waitForResponse((r) => r.url().includes("/api/account/accreditation") && r.request().method() === "POST");

async function autoSaveFill(page: Page, field: Locator, value: string): Promise<void> {
  await Promise.all([savePost(page), (async () => { await field.fill(value); await field.blur(); })()]);
}

async function autoSaveClick(page: Page, locator: Locator): Promise<void> {
  await Promise.all([savePost(page), locator.click()]);
}

// Upload and "add" forms are full-page POSTs that redirect and reload.
async function submitAndSettle(page: Page, action: string, trigger: () => Promise<void>): Promise<void> {
  const posted = page.waitForResponse((r) => r.url().includes(action) && r.request().method() === "POST");
  await trigger();
  await posted;
  await page.waitForLoadState("load");
}

type Register = { first: string | null; round: string };

/** The admin's register as the run found it, then set to the five-year date. */
async function arrange(): Promise<Register> {
  await removeFinished();
  return withDb(async (sql) => {
    const [m] = await sql<{ first: string | null; round: string }[]>`
      select ukcp_first_registered::text as first, ukcp_round::text as round from members where lower(email) = ${ADMIN_EMAIL}`;
    await sql`update members set ukcp_first_registered = ${FIRST_REGISTERED}, ukcp_round = 'june' where lower(email) = ${ADMIN_EMAIL}`;
    return { first: m!.first, round: m!.round };
  });
}

/** The admin's FINISHED submission, in whatever state a run left it: through
 *  the database, because a member deletes only a draft and this ends on a
 *  submitted one. Its CPD, supervision and summary rows cascade. */
async function removeFinished(): Promise<void> {
  await withDb(async (sql) => {
    const subs = await sql<{ id: string }[]>`
      select s.id from accreditation_submissions s join members m on m.id = s.member_id
      where lower(m.email) = ${ADMIN_EMAIL} and s.year = ${FINISHED}`;
    for (const { id } of subs) {
      await sql`delete from contributions where type = 'registration_fee' and metadata->>'submissionId' = ${id}`;
      await sql`delete from accreditation_submissions where id = ${id}`;
    }
  });
}

async function restore(prior: Register | null): Promise<void> {
  await removeFinished();
  if (!prior) return;
  await withDb(async (sql) => {
    await sql`update members set ukcp_first_registered = ${prior.first}, ukcp_round = ${prior.round}::ukcp_round where lower(email) = ${ADMIN_EMAIL}`;
  });
}

test("a registrant in their five-year year completes the re-accreditation and submits it", async ({ page }) => {
  test.setTimeout(150_000);
  expect(isFiveYearYear(FINISHED, FIRST_REGISTERED, "june"), "the arranged date makes the finished year a five-year").toBe(true);
  let prior: Register | null = null;
  try {
    prior = await arrange();
    await loginAsAdmin(page);

    // The account card names it, at its own fee.
    await page.goto("/account");
    const card = page.locator("div", { has: page.getByRole("heading", { name: "UKCP five-year re-accreditation", exact: true }) }).last();
    await expect(card, "the registration card names the five-year").toBeVisible();
    await expect(card.getByText("£70")).toBeVisible();

    await page.goto(`/account/accreditation?year=${FINISHED}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("UKCP five-year re-accreditation");
    await page.getByRole("button", { name: "Start re-accreditation" }).click();
    await expect(page.locator("[data-wizard]"), "the re-accreditation is open for editing").toHaveCount(1);
    for (const name of ["Five years of CPD", "Personal reflection"]) await expect(page.getByRole("tab", { name, exact: true }), `the five-year adds "${name}"`).toBeVisible();

    const pdf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF", "utf8");

    await openTab(page, "Declarations");
    for (const name of ["declComplaints", "declDisciplined", "declCriminal", "declSuspended"]) {
      await autoSaveClick(page, page.locator(`label:has(input[name="${name}"][value="no"])`));
    }

    // Insurance: as the annual's, and done only once online cover is answered.
    await openTab(page, "Insurance");
    await autoSaveFill(page, page.locator('input[name="insuranceProvider"]'), "Howden Professional");
    await autoSaveFill(page, page.locator('input[name="insurancePolicyNo"]'), "PII-2013");
    await autoSaveFill(page, page.locator('input[name="insuranceExpiry"]'), "2030-12-31");
    const certUpload = page.locator('form[action="/api/account/accreditation/insurance-evidence"]:has(input[type="file"])');
    await submitAndSettle(page, "/insurance-evidence", async () => {
      await certUpload.locator('input[type="file"]').setInputFiles({ name: "insurance.pdf", mimeType: "application/pdf", buffer: pdf });
      await certUpload.getByRole("button", { name: "Attach certificate" }).click();
    });
    await openTab(page, "Insurance");
    await expect(stepDone(page, "Insurance"), "with online cover unanswered the step is open").not.toHaveClass(/bg-good/);
    await autoSaveClick(page, page.locator('label:has(input[name="insuranceCoversOnline"][value="yes"])'));
    await expect(stepDone(page, "Insurance")).toHaveClass(/bg-good/);

    await openTab(page, "Hours");
    await autoSaveFill(page, page.locator('input[name="privateClientHours"]'), "120");

    await openTab(page, "Supervision");
    await submitAndSettle(page, "/api/account/accreditation", async () => {
      await page.locator('input[name="supervisorName"]').fill("Dr Hester Vale");
      await page.getByRole("button", { name: "Add supervisor" }).click();
    });
    await openTab(page, "Supervision");
    const supConfirm = page.locator('form[action="/api/account/accreditation/supervision-confirmation"]:has(input[type="file"])');
    await submitAndSettle(page, "/supervision-confirmation", async () => {
      await supConfirm.locator('input[type="file"]').setInputFiles({ name: "supervisor-letter.pdf", mimeType: "application/pdf", buffer: pdf });
      await supConfirm.getByRole("button", { name: "Upload confirmation" }).click();
    });

    // CPD: 30 evidenced hours would complete an annual renewal; on a five-year
    // the 2 unevidenced hours beside them hold the step open.
    await openTab(page, "CPD");
    await submitAndSettle(page, "/api/account/accreditation", async () => {
      const add = page.locator('form:has(input[value="add-cpd"])');
      await add.locator('select[name="activityType"]').selectOption("1");
      await add.locator('input[name="hours"]').fill("30");
      await add.locator('input[name="evidence"]').setInputFiles({ name: "course-certificate.pdf", mimeType: "application/pdf", buffer: pdf });
      await add.getByRole("button", { name: "Add activity" }).click();
    });
    await openTab(page, "CPD");
    await submitAndSettle(page, "/api/account/accreditation", async () => {
      const add = page.locator('form:has(input[value="add-cpd"])');
      await add.locator('select[name="activityType"]').selectOption("7");
      await add.locator('input[name="hours"]').fill("2");
      await add.getByRole("button", { name: "Add activity" }).click();
    });
    await openTab(page, "CPD");
    await expect(page.getByText("For this year your CPD activities need evidence, for example a certificate, a receipt or another record.")).toBeVisible();
    await expect(stepDone(page, "CPD"), "one line without evidence keeps the step open").not.toHaveClass(/bg-good/);
    const cpdUpload = page.locator('form[action="/api/account/accreditation/evidence"]:has(input[type="file"])');
    await expect(cpdUpload.getByText("Needs evidence")).toBeVisible();
    await submitAndSettle(page, "/api/account/accreditation/evidence", async () => {
      await cpdUpload.locator('input[type="file"]').setInputFiles({ name: "reading-notes.pdf", mimeType: "application/pdf", buffer: pdf });
      await cpdUpload.getByRole("button", { name: "Attach evidence" }).click();
    });
    await openTab(page, "CPD");
    await expect(stepDone(page, "CPD"), "every line evidenced completes the step").toHaveClass(/bg-good/);

    // Five years of CPD: the four years before; any Harbour holds no renewal
    // for is entered by hand. The totals follow each save.
    await openTab(page, "Five years of CPD");
    const toEnter = page.locator("[data-summary-year]:has(form[data-autosave])");
    const count = await toEnter.count();
    expect(count, "with no renewals on file, every summary year is entered").toBe(4);
    for (let i = 0; i < count; i++) {
      const year = toEnter.nth(i);
      await autoSaveFill(page, year.locator('input[name="categoryAHours"]'), "20");
      await autoSaveFill(page, year.locator('input[name="categoryBHours"]'), "10");
      await autoSaveClick(page, year.locator('input[name="activityTypes"][value="2"]'));
    }
    // 4 × 30h entered, plus the year's 32h.
    await expect(page.locator('[data-refresh="five-year-totals"]')).toContainText("152h");
    await expect(stepDone(page, "Five years of CPD")).toHaveClass(/bg-good/);

    // The reflection: typed, with its count; then uploaded instead.
    await openTab(page, "Personal reflection");
    await expect(stepDone(page, "Personal reflection")).not.toHaveClass(/bg-good/);
    const box = page.locator("textarea[name=reflection]");
    await autoSaveFill(page, box, "Five years of reading Heidegger with supervisees has changed how I listen.");
    await expect(page.locator("[data-word-count]")).toHaveText("12 words");
    await expect(stepDone(page, "Personal reflection")).toHaveClass(/bg-good/);
    const reflectionUpload = page.locator('form[action="/api/account/accreditation/reflection"]:has(input[type="file"])');
    const upload = () =>
      submitAndSettle(page, "/accreditation/reflection", async () => {
        await reflectionUpload.locator('input[type="file"]').setInputFiles({ name: "reflection.pdf", mimeType: "application/pdf", buffer: pdf });
        await reflectionUpload.getByRole("button", { name: "Upload file" }).click();
      });
    await upload();
    await openTab(page, "Personal reflection");
    await expect(page.locator('[data-tab-panel="8"]').getByText("📎 reflection.pdf"), "the file stands in for the text").toBeVisible();
    await expect(page.locator('[data-tab-panel="8"]').getByRole("link", { name: "📎 reflection.pdf" }), "the file opens from its own download").toHaveAttribute("href", /^\/api\/accreditation\/reflection\//);
    await expect(box, "and the box gives way to it").toHaveCount(0);
    // Removing the file brings back the text typed before it; then the file again.
    await submitAndSettle(page, "/accreditation/reflection", async () => {
      await page.locator('[data-tab-panel="8"]').getByRole("button", { name: "remove", exact: true }).click();
    });
    await openTab(page, "Personal reflection");
    await expect(box, "the text was kept behind the file").toHaveValue("Five years of reading Heidegger with supervisees has changed how I listen.");
    // The file again, dragged onto the box this time: it lands in the box's
    // input as if chosen, and the box's button sends it.
    await submitAndSettle(page, "/accreditation/reflection", async () => {
      const dropped = await page.evaluateHandle((body) => {
        const dt = new DataTransfer();
        dt.items.add(new File([body], "reflection.pdf", { type: "application/pdf" }));
        return dt;
      }, pdf.toString("utf8"));
      await reflectionUpload.dispatchEvent("drop", { dataTransfer: dropped });
      expect(await reflectionUpload.locator('input[type="file"]').evaluate((i: HTMLInputElement) => i.files?.[0]?.name), "the dropped file is the one chosen").toBe("reflection.pdf");
      await reflectionUpload.getByRole("button", { name: "Upload file" }).click();
    });
    await openTab(page, "Personal reflection");
    await expect(page.locator('[data-tab-panel="8"]').getByText("📎 reflection.pdf")).toBeVisible();

    // Review & submit, at the five-year fee.
    const reviewTab = page.getByRole("tab", { name: "Review & submit", exact: true });
    await expect(reviewTab).not.toHaveAttribute("aria-disabled", "true", { timeout: 20_000 });
    await reviewTab.click();
    const review = page.locator("[data-submit-area]");
    await expect(review.getByText("Covers online work")).toBeVisible();
    await expect(review.getByText(/152h of 250h over five years/)).toBeVisible();
    await expect(review.getByText("📎 reflection.pdf")).toBeVisible();
    // Pay first, then submit, at the five-year's own fee. This server has no
    // Stripe, so the payment cannot start and the draft stays as it was.
    const pay = page.getByRole("button", { name: "Pay the £70 fee" });
    await expect(pay).toBeEnabled();
    await page.locator('form:has(input[value="submit"]) input[type="checkbox"]').check();
    await pay.click();
    await expect(page.getByText(PAYMENT_REFUSAL)).toBeVisible();
    await expect(page.getByText(/● Draft/), "nothing submitted without a payment").toBeVisible();

    // The fee recorded as paid, standing in for the payment (whose settlement
    // ukcp-pay-first.integration drives): with nothing owed the button submits.
    await withDb((sql) => sql`
      update accreditation_submissions set fee_paid = true, fee_paid_at = now()
      where year = ${FINISHED} and member_id = (select id from members where lower(email) = ${ADMIN_EMAIL})`);
    await page.goto(`/account/accreditation?year=${FINISHED}`);
    await page.getByRole("tab", { name: "Review & submit", exact: true }).click();
    await page.locator('form:has(input[value="submit"]) input[type="checkbox"]').check();
    await page.getByRole("button", { name: "Submit for review" }).click();

    await expect(page.getByText(/● Submitted: under review/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Five years of CPD" })).toBeVisible();
    await expect(page.getByText(/152h of 250h over five years · Category A \d+h of 125h/), "the read-only copy names the minimums as review does").toBeVisible();
    await expect(page.getByRole("heading", { name: "Personal reflection" })).toBeVisible();
  } finally {
    await restore(prior);
  }
});
