import { and, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { memberCommunications } from "../db/schema/index.js";
import { deliveryStamp } from "../lib/email-only-to.js";
import type { SystemEmailKey } from "../lib/system-email-templates.js";
import { WELCOME_UNCONFIRMED } from "../lib/welcome-reminders.js";

import { type SendResult, surelyNotSent } from "./email.js";
import { refusedByList } from "./refused-email-notice.js";

// A claim on an automatic email: its timeline row, written BEFORE the send, so
// two callers cannot both send it and an email SES may have accepted is never
// sent again. Until the send is known to have gone the row reads "Not confirmed
// as sent.", which is what a process that dies in between leaves behind.

type Claim = { memberId: string; kind: string; subject: string; externalRef: string };

/** The claim's id, or null when somebody else has it. */
export async function claimEmail(claim: Claim): Promise<string | null> {
  const [row] = await db
    .insert(memberCommunications)
    .values({ ...claim, channel: "email", body: WELCOME_UNCONFIRMED, sentBy: "system" })
    // Bare: the only unique constraint is the partial (member_id, external_ref)
    // index, and naming a partial index's columns as the target needs its
    // predicate restated beside them.
    .onConflictDoNothing()
    .returning({ id: memberCommunications.id });
  return row?.id ?? null;
}

/** The once-only key of a send `alreadySent` guards. A row written while mail
 *  was diverted or held does not count once the mode is cleared
 *  (services/renewal-reminders.ts), so it must not hold the key either. */
export function onceRef(kind: string): string {
  const stamp = deliveryStamp();
  return stamp ? `${kind} ${stamp}` : kind;
}

/** Close a claim on what the send answered: keep the copy that went, give the
 *  claim back when nothing left, and otherwise leave it not confirmed. */
export async function settleClaim(id: string, result: SendResult, body: string): Promise<"sent" | "unconfirmed" | "released"> {
  if (result.ok) {
    await db.update(memberCommunications).set({ body }).where(eq(memberCommunications.id, id));
    return "sent";
  }
  if (!surelyNotSent(result)) return "unconfirmed";
  await db.delete(memberCommunications).where(eq(memberCommunications.id, id));
  return "released";
}

/** A retry of a send that was not confirmed: its claim goes, so the whole send
 *  can run afresh. */
export async function releaseUnconfirmed(memberId: string, externalRef: string): Promise<void> {
  await db.delete(memberCommunications).where(and(eq(memberCommunications.memberId, memberId), eq(memberCommunications.externalRef, externalRef), eq(memberCommunications.body, WELCOME_UNCONFIRMED)));
}

/** `unanswered`: it may have arrived, and its claim stays. `unsent`: it
 *  certainly did not leave. */
export type ClaimedOutcome = "sent" | "unanswered" | "unsent" | "refused" | "dormant";

/** Send a claimed system email once, and close the claim on the answer.
 *  Anything thrown before SES is asked gives the claim back and is thrown on. */
export async function sendClaimedEmail(
  claimId: string,
  key: SystemEmailKey,
  to: string,
  opts: { vars?: Record<string, string>; ctaUrl?: string | null; footerLinks?: import("./email-templates.js").FooterLinks },
  kept?: (text: string) => string,
): Promise<{ outcome: ClaimedOutcome; subject: string }> {
  const release = () => db.delete(memberCommunications).where(eq(memberCommunications.id, claimId));
  let answer;
  try {
    const { sendSystemEmail } = await import("./system-emails.js");
    answer = await sendSystemEmail(key, to, opts);
  } catch (e) {
    await release();
    throw e;
  }
  const { result, subject, text } = answer;
  if (result.ok) {
    // It has gone: a fault here leaves the row not confirmed, and must not read
    // to the caller as a send that failed.
    try {
      await settleClaim(claimId, result, kept ? kept(text) : text);
    } catch (e) {
      console.error(`[email-claim] sent, but the record was not updated (${e instanceof Error ? e.message : String(e)})`);
    }
    return { outcome: "sent", subject };
  }
  if (!refusedByList(result) && result.reason === "error" && !surelyNotSent(result)) return { outcome: "unanswered", subject };
  await release();
  return { outcome: refusedByList(result) ? "refused" : result.reason === "error" ? "unsent" : "dormant", subject };
}
