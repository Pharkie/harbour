import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { memberCommunications } from "../db/schema/index.js";
import type { SystemEmailKey } from "../lib/system-email-templates.js";
import { WELCOME_UNCONFIRMED } from "../lib/welcome-reminders.js";

import { type SendResult, sendEmail, surelyNotSent } from "./email.js";
import { settleClaim } from "./email-claim.js";
import { type MissedEmail, refusedByList, tellStaffMissed } from "./refused-email-notice.js";

// A one-off service email, where a second copy does no harm: one SES did not
// answer for, or that certainly did not leave, is queued and the SAME message
// sent again with backoff. Its claim (services/email-claim.ts) stays, reading
// not confirmed, so no other path or run sends it too. After the last try staff
// are told. Mail to many is never repeated this way.

type Headline = { one: string; many: string };

export type EmailResend = {
  /** The timeline row to close; null where the email has none. */
  claimId: string | null;
  message: { to: string; subject: string; html: string; text: string };
  /** The copy the timeline keeps once it has gone. */
  kept: string;
  missed: MissedEmail;
  refused: Headline;
  unconfirmed: Headline;
};

/** `queued`: not known to have gone; a job has it, or (with the queue out of
 *  reach) its row is reported by the daily read. `dormant`: email is off. */
export type OnceOutcome = "sent" | "queued" | "refused" | "dormant" | "unsent";

async function queue(resend: EmailResend): Promise<void> {
  try {
    const { enqueueEmailResend } = await import("./jobs.js");
    await enqueueEmailResend({ resend });
  } catch (e) {
    console.error(`[email-resend] not queued (${e instanceof Error ? e.message : String(e)})`);
    await tellStaffMissed("unconfirmed", resend.unconfirmed, [resend.missed]);
  }
}

/** Queue one that a sender tried itself and could not confirm. */
export const queueResend = queue;

const release = async (claimId: string | null): Promise<void> => {
  if (claimId) await db.delete(memberCommunications).where(eq(memberCommunications.id, claimId));
};

/**
 * Send a system email that has been claimed (or has no row). A refusal by the
 * do-not-email list is the caller's to tell, so a run can name everyone in one
 * notice. Anything thrown before SES is asked gives the claim back and is
 * thrown on.
 */
export async function sendClaimedOrQueue(args: {
  claimId: string | null;
  to: string;
  key: SystemEmailKey;
  opts: { vars?: Record<string, string>; ctaUrl?: string | null; footerLinks?: import("./email-templates.js").FooterLinks };
  missed: (subject: string) => MissedEmail;
  unconfirmed: Headline;
  refused: Headline;
  kept?: (text: string) => string;
  /** The caller runs the whole send again for one that certainly did not leave,
   *  so only one that may have left is queued. */
  rerunUnsent?: boolean;
}): Promise<{ outcome: OnceOutcome; subject: string; text: string; result: SendResult }> {
  let sent;
  try {
    const { sendSystemEmail } = await import("./system-emails.js");
    sent = await sendSystemEmail(args.key, args.to, args.opts);
  } catch (e) {
    await release(args.claimId);
    throw e;
  }
  const { result, subject, text, html } = sent;
  const kept = args.kept ? args.kept(text) : text;
  const done = (outcome: OnceOutcome) => ({ outcome, subject, text, result });
  if (result.ok) {
    if (args.claimId) await settleClaim(args.claimId, result, kept);
    return done("sent");
  }
  if (refusedByList(result)) {
    await release(args.claimId);
    return done("refused");
  }
  if (result.reason !== "error") {
    await release(args.claimId);
    return done("dormant");
  }
  if (args.rerunUnsent && surelyNotSent(result)) {
    await release(args.claimId);
    return done("unsent");
  }
  await queue({ claimId: args.claimId, message: { to: args.to, subject, html, text }, kept, missed: args.missed(subject), refused: args.refused, unconfirmed: args.unconfirmed });
  return done("queued");
}

/** The job's body. Throws while it has not gone, the last try included, so
 *  monitoring counts it. */
export async function runEmailResend(resend: EmailResend, { lastAttempt }: { lastAttempt: boolean }): Promise<void> {
  if (resend.claimId) {
    const [row] = await db.select({ body: memberCommunications.body }).from(memberCommunications).where(eq(memberCommunications.id, resend.claimId));
    if (row?.body !== WELCOME_UNCONFIRMED) return; // gone, or since confirmed
  }
  const result = await sendEmail(resend.message);
  if (result.ok) {
    if (resend.claimId) await settleClaim(resend.claimId, result, resend.kept);
    return;
  }
  if (refusedByList(result) || result.reason !== "error") {
    await release(resend.claimId);
    if (refusedByList(result)) await tellStaffMissed("refused", resend.refused, [resend.missed]);
    return;
  }
  if (lastAttempt) await tellStaffMissed("unconfirmed", resend.unconfirmed, [resend.missed]);
  throw new Error(`email resend ${resend.missed.once}: ${result.detail ?? "send failed"}`);
}
