import { expect } from "@playwright/test";

import { withDb } from "./_db.js";
import { mailbox } from "../../src/lib/org";

export const AUTO_RENEWER_EMAIL = mailbox("renew-auto");
export const FREE_YEAR_ENDING_EMAIL = mailbox("freeyear-ending");
export const LIFE_EMAIL = mailbox("life");
export const QUALIFIED_EMAIL = mailbox("qualified");

/**
 * Put a scenario login's wizard record back as the seed leaves it: no cut-over
 * journey (`member_onboarding`), no annual round (`member_renewal_checks`), and
 * the membership survey not asked (`equality_prompts`), in any cycle.
 *
 * 🛑 THE APP HAS NO ROUTE FOR THIS, ON PURPOSE. A recorded round is one-way
 * (`hasConfirmedThisCycle` stops the reminders and the funnel for the year), so
 * a spec that presses the finish's Submit calls this at its START, which is
 * where the precondition has to be made, and again in a `finally`, so the next
 * spec meets the seeded member rather than this one's leftovers.
 *
 * Deleting the rows IS the seeded state: the seed writes none of the three for
 * a named login on the organisation's domain (`mailbox()`) (`seedMembershipSurvey` in
 * src/db/seed.ts writes survey prompts for `@example.org` fixtures only).
 */
export async function resetWizardRecord(email: string): Promise<void> {
  await withDb(async (sql) => {
    const [member] = await sql<{ id: string }[]>`select id from members where email = ${email}`;
    expect(member, `the ${email} fixture must exist: src/db/seed.ts`).toBeTruthy();
    await sql`delete from member_onboarding where member_id = ${member!.id}`;
    await sql`delete from member_renewal_checks where member_id = ${member!.id}`;
    await sql`delete from equality_prompts where member_id = ${member!.id}`;
  });
}
