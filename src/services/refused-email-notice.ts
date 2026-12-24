import { createHash } from "node:crypto";

import { inArray } from "drizzle-orm";

import { db } from "../db/client.js";
import { members } from "../db/schema/index.js";
import { nameOf } from "../lib/member-name.js";
import type { SendResult } from "./email.js";
import { consume, refund, YEAR_SECONDS, YEARLY_KEY } from "./rate-limit.js";
import { SUPPRESSED_DETAIL } from "./ses.js";

/** An automatic email a member may not have had. `once` names what it was
 *  about, the same on every day it is looked at. */
export type MissedEmail = { subject: string; once: string } & (
  | { memberId: string }
  /** Somebody with no record: told apart by their address, which the notice
   *  never prints, and named as given. */
  | { memberId: null; name: string; who: string }
);

/** Whether a send failed because the address is on the do-not-email list, so
 *  every later try is refused too. */
export const refusedByList = (result: SendResult): boolean => !result.ok && result.reason === "error" && result.detail === SUPPRESSED_DETAIL;

/** Why it was missed: refused by the list, or not confirmed as sent. */
const WHY = {
  refused: {
    key: "email-listed",
    one: (subject: string, name: string) => `“${subject}” couldn’t be emailed to ${name}: their address is on the do-not-email list.`,
    many: "These emails couldn’t be sent, because each address is on the do-not-email list.",
  },
  unconfirmed: {
    key: "email-unconfirmed",
    one: (subject: string, name: string) => `“${subject}” to ${name} is not confirmed as sent. Check with them whether it arrived.`,
    many: "These emails are not confirmed as sent. Check with each person whether theirs arrived.",
  },
};

/** An unconfirmed email that is no longer true (cancelled, refunded or paid
 *  since): its row stays, and nobody is asked to chase it. Counted as already
 *  reported, so no later read names it. */
export async function neverChase(memberId: string, once: string): Promise<void> {
  await consume(`${YEARLY_KEY}${WHY.unconfirmed.key}:${memberId}:${once}`, 1, YEAR_SECONDS);
}

/**
 * Tell staff which automatic emails were missed: one notice for a whole run,
 * naming only those not already reported. One nobody could be sent is not
 * counted as reported, and is queued to be tried again (`retry`). The payment
 * emails' counterpart is `tellStaffUnsent` (services/payment-emails.ts). Never
 * throws; false when the notice did not go.
 */
/** A guest's key in the once-key, so a queued notice holds no address. */
export const guestWho = (email: string): string => createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 24);

export async function tellStaffMissed(why: keyof typeof WHY, headline: { one: string; many: string }, missed: MissedEmail[], { retry = true } = {}): Promise<boolean> {
  const wording = WHY[why];
  const claimed: string[] = [];
  let told = false;
  let owed = false;
  try {
    const fresh: MissedEmail[] = [];
    for (const m of missed) {
      const who = m.memberId ?? m.who;
      const key = `${YEARLY_KEY}${wording.key}:${who}:${m.once}`;
      if (!(await consume(key, 1, YEAR_SECONDS))) continue;
      claimed.push(key);
      fresh.push(m);
    }
    if (fresh.length === 0) return true;
    owed = true;
    const { noticeText, sendStaffNotice } = await import("./staff-change-notice.js");
    const rows = await db
      .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
      .from(members)
      .where(inArray(members.id, fresh.flatMap((m) => (m.memberId ? [m.memberId] : []))));
    const names = new Map(rows.map((m) => [m.id, noticeText(nameOf(m))]));
    const name = (m: MissedEmail) => (m.memberId === null ? noticeText(m.name) || "a guest" : names.get(m.memberId) || "a member");
    const [first] = fresh;
    const what = fresh.length === 1 ? wording.one(first!.subject, name(first!)) : [wording.many, ...fresh.map((m) => `${name(m)}: “${m.subject}”`)].join("\n\n");
    told = await sendStaffNotice({ headline: fresh.length === 1 ? headline.one : headline.many, what, at: new Date() });
  } catch (e) {
    console.error(`[refused-email-notice] staff not told of missed emails (${e instanceof Error ? e.message : String(e)})`);
  } finally {
    if (!told) for (const key of claimed) await refund(key);
  }
  // A claim or a lookup that failed is owed too.
  if (retry && !told && (owed || missed.length > 0)) {
    try {
      const { enqueueMissedNotice } = await import("./jobs.js");
      await enqueueMissedNotice({ why, headline, missed });
    } catch (e) {
      console.error(`[refused-email-notice] the notice was not queued (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return told;
}
