import { expect, test } from "@playwright/test";
import postgres from "postgres";

import { loginAsQualifiedMember } from "../_auth";
import { STRIPE_STUB_CONTROL_PATH, stripeStubUrl } from "../_stripe-stub-url";
// From lib/, not the service: pure date arithmetic, so no database connection
// opens inside the Playwright process.
import { submittableRegistrationYear } from "../../../src/lib/registration-cycle";
import { mailbox } from "../../../src/lib/org";

// A renewal submitted before its UKCP fee was paid (submitted renewals have
// been paid for first since pay-first; these are the ones from before) pays
// it from /account/accreditation: the Pay button posts to
// /api/account/accreditation/pay-fee, which asks Stripe for a Checkout
// Session. The stub refuses every call, so the spec proves the button reached
// Stripe through the route by the stub's log, and that the refusal lands back
// on the renewal in the house sentence.
//
// The renewal is arranged in SQL: a submitted renewal takes six finished steps
// and a finished cycle, and only the admin login is a UKCP registrant, whose
// renewal account-accreditation.spec.ts walks. So it belongs to the qualified
// member, as a former registrant's would, and nothing else reads it.

const EMAIL = mailbox("qualified");
const YEAR = submittableRegistrationYear("june");
const control = `${stripeStubUrl()}${STRIPE_STUB_CONTROL_PATH}`;

/** Typed out rather than imported from src/lib/payment-refusal.ts: a spec that
 *  imports the string it checks passes whatever the string says. */
const REFUSAL = "Payment could not be started. Nothing has been taken; please try again in a few minutes.";

async function withDb<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const url = process.env.DATABASE_URL;
  expect(url, "DATABASE_URL: the server's database, set by global setup").toBeTruthy();
  const sql = postgres(url!, { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end({ timeout: 2 });
  }
}

/** Removes this spec's renewal and the pending fee row the route makes for it. */
async function removeRenewal(): Promise<void> {
  await withDb(async (sql) => {
    const subs = await sql<{ id: string }[]>`
      select s.id from accreditation_submissions s join members m on m.id = s.member_id
      where m.email = ${EMAIL} and s.year = ${YEAR}`;
    for (const { id } of subs) {
      await sql`delete from contributions where type = 'registration_fee' and metadata->>'submissionId' = ${id}`;
      await sql`delete from accreditation_submissions where id = ${id}`;
    }
  });
}

test("an outstanding UKCP fee is paid from the renewal, through the pay-fee route", async ({ page }) => {
  // Arranged at the start: a reused stub or an earlier run's renewal would hand
  // this spec somebody else's evidence.
  const cleared = await page.request.delete(control);
  expect(cleared.ok(), "the Stripe stub answers its control path — is it running?").toBe(true);
  await removeRenewal();
  await withDb(async (sql) => {
    const rows = await sql`
      insert into accreditation_submissions (member_id, year, status, fee_paid, fee_amount_pennies, declaration_signed_at)
      select id, ${YEAR}, 'submitted', false, 5500, now() from members where email = ${EMAIL}
      returning id`;
    expect(rows.length, `a submitted, unpaid renewal for ${EMAIL}`).toBe(1);
  });

  try {
    await loginAsQualifiedMember(page);

    const LINE = "The £55 fee is still outstanding.";
    const notice = page.locator("[data-action-required]");
    const payForms = page.locator('form[action="/api/account/accreditation/pay-fee"]');

    // The line and its button in the status card at the top, and nowhere else.
    await page.goto(`/account/accreditation?year=${YEAR}`);
    const statusCard = page.locator("div.rounded", { has: page.getByText("Submitted: under review") });
    await expect(notice).toHaveCount(1);
    await expect(notice).not.toHaveAttribute("role", "alert");
    await expect(statusCard.locator("[data-action-required]").getByText(LINE, { exact: true })).toBeVisible();
    await expect(payForms).toHaveCount(1);
    await statusCard.getByRole("button", { name: "Pay the £55 fee" }).click();
    await page.waitForURL(/\/account\/accreditation\?.*error=payment-unavailable/);
    await expect(page.getByText(REFUSAL)).toBeVisible();

    const seen = (await (await page.request.get(control)).json()) as { requests: { method: string; path: string }[] };
    expect(
      seen.requests.filter((r) => `${r.method} ${r.path}` === "POST /v1/checkout/sessions"),
      "the press asked Stripe (the stub) for a Checkout Session",
    ).toHaveLength(1);
  } finally {
    await removeRenewal();
  }
});
