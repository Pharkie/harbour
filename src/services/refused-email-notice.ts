import { inArray } from "drizzle-orm";

import { db } from "../db/client.js";
import { members } from "../db/schema/index.js";
import { nameOf } from "../lib/member-name.js";
import type { SendResult } from "./email.js";
import { consume, YEAR_SECONDS, YEARLY_KEY } from "./rate-limit.js";
import { SUPPRESSED_DETAIL } from "./ses.js";

/** An automatic email the do-not-email list refused. `once` names what it was
 *  about, the same on every day it is tried. */
export type RefusedEmail = { memberId: string; subject: string; once: string };

/** Whether a send failed because the address is on the do-not-email list, so
 *  every later try is refused too. */
export const refusedByList = (result: SendResult): boolean => !result.ok && result.reason === "error" && result.detail === SUPPRESSED_DETAIL;

/**
 * Tell staff which automatic emails the do-not-email list refused: one notice
 * for a whole run, naming only those not already reported. The payment emails'
 * counterpart is `tellStaffUnsent` (services/payment-emails.ts). Never throws.
 */
export async function tellStaffRefused(headline: { one: string; many: string }, refused: RefusedEmail[]): Promise<void> {
  try {
    const fresh: RefusedEmail[] = [];
    for (const r of refused) if (await consume(`${YEARLY_KEY}email-listed:${r.memberId}:${r.once}`, 1, YEAR_SECONDS)) fresh.push(r);
    if (fresh.length === 0) return;
    const { noticeText, sendStaffNotice } = await import("./staff-change-notice.js");
    const rows = await db
      .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
      .from(members)
      .where(inArray(members.id, fresh.map((r) => r.memberId)));
    const names = new Map(rows.map((m) => [m.id, noticeText(nameOf(m))]));
    const name = (r: RefusedEmail) => names.get(r.memberId) ?? "a member";
    const [first] = fresh;
    const what =
      fresh.length === 1
        ? `“${first!.subject}” couldn’t be emailed to ${name(first!)}: their address is on the do-not-email list.`
        : ["These emails couldn’t be sent, because each address is on the do-not-email list.", ...fresh.map((r) => `${name(r)}: “${r.subject}”`)].join("\n\n");
    await sendStaffNotice({ headline: fresh.length === 1 ? headline.one : headline.many, what, at: new Date() });
  } catch (e) {
    console.error(`[refused-email-notice] staff not told of unsent emails (${e instanceof Error ? e.message : String(e)})`);
  }
}
