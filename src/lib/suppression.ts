import { ORG_SHORT_NAME } from "./org.js";

/** Why an address is on the do-not-email list (`email_suppressions.reason`). */
export type SuppressionReason = "bounce" | "complaint" | "manual";

/** How a row's `detail` starts when all it records is that Mailchimp gave up on
 *  the address (imported, or its webhook's). */
export const MAILCHIMP_CLEANED = "Mailchimp cleaned";

/** Whether a row stops service email (password resets, receipts and the like).
 *  Every row stops bulk email; an old Mailchimp bounce stops nothing else. */
export const stopsServiceEmail = (row: { reason: string; detail: string | null }): boolean =>
  !(row.reason === "bounce" && row.detail?.startsWith(MAILCHIMP_CLEANED));

/** The reason, to follow the address or "Their address" in a staff message. */
export const listedBecause = (reason: SuppressionReason | string, whose: string = ORG_SHORT_NAME): string =>
  reason === "complaint" ? `reported ${whose} mail as spam` : reason === "bounce" ? "is bouncing" : "is on the do-not-email list";
