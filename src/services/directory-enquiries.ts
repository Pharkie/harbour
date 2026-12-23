import { createHash } from "node:crypto";

import { db } from "../db/client.js";
import { directoryEnquiries } from "../db/schema/index.js";
import { consume } from "./rate-limit.js";
import { sendEmail } from "./email.js";
import { relayEmail } from "./email-templates.js";
import { getOfficeEmail } from "./settings.js";
import { ORG_SHORT_NAME } from "../lib/org.js";

// The public directory's enquiry relay: what it allows, and what it records.
//
// 🛑 THE THREAT IS NOT ONE MEMBER BEING PESTERED. It is somebody deciding to
// contact EVERY therapist in the directory — a mailing list of several hundred
// psychotherapists, hand-verified, with a relay that puts the Society's own
// domain in the From line. The per-member limit does nothing against that: you
// send each person one message and stay inside every per-target rule there is.
//
// Only a GLOBAL cap stops it, so there is one. Expect roughly one genuine
// enquiry every couple of days, so five an hour across the whole directory is
// generous by two orders of magnitude and still turns "contact all 200 tonight"
// into a job lasting days. Assume the honeypot will be beaten — a language model
// reads a form better than a regex hides one — and that per-IP limits are worth
// little to anyone renting addresses. The global cap is the control that does
// not depend on recognising the attacker.

export const GLOBAL_HOURLY_LIMIT = 5;
export const PER_SENDER_HOURLY_LIMIT = 5;
export const PER_TARGET_HOURLY_LIMIT = 10;

/**
 * What became of an enquiry.
 *
 * 🛑 `sent` MEANS DELIVERED. While SES is not configured the relay still accepts
 * the enquiry — the visitor has done their part — but nothing leaves the
 * building, and recording that as `sent` would put an event in the log that
 * never happened: an inflated answer to "how many enquiries have I had?", and an
 * abuse trail describing deliveries nobody received. `email_dormant` is that
 * case, kept separate so the two can never be confused.
 */
export type EnquiryOutcome = "sent" | "email_dormant" | "rate_limited" | "honeypot" | "invalid" | "no_recipient" | "send_failed";

/** One-way, and unsalted on purpose: the office needs to see that the SAME
 *  sender is hitting many members, which needs equality across rows. It never
 *  needs to read the address back. */
const digest = (v: string): string | null => (v.trim() ? createHash("sha256").update(v.trim().toLowerCase()).digest("hex") : null);

/**
 * Record that an enquiry was attempted, and how it ended.
 *
 * Never throws: a failure to write the log must not stop a legitimate enquiry
 * reaching a therapist, and must not tell a prober that anything happened.
 */
export async function logEnquiry(input: {
  memberId: string | null;
  outcome: EnquiryOutcome;
  senderEmail?: string;
  senderIp?: string;
}): Promise<void> {
  try {
    await db.insert(directoryEnquiries).values({
      memberId: input.memberId,
      outcome: input.outcome,
      senderEmailSha256: digest(input.senderEmail ?? ""),
      senderIpSha256: digest(input.senderIp ?? ""),
    });
  } catch (err) {
    console.error("[enquiry] failed to log", err);
  }
}

/**
 * Take one slot off the global hourly allowance.
 *
 * When it refuses, tell the office — ONCE an hour, through its own limiter, so
 * the warning about a flood cannot itself become one. A cap nobody is told
 * about is indistinguishable from a broken relay.
 */
export async function consumeGlobalAllowance(): Promise<boolean> {
  const ok = await consume("enquire:global", GLOBAL_HOURLY_LIMIT, 60 * 60);
  if (ok) return true;

  if (await consume("enquire:global-alert", 1, 60 * 60)) {
    try {
      const office = await getOfficeEmail();
      await sendEmail({
        to: office,
        subject: `${ORG_SHORT_NAME} directory: enquiry relay has hit its hourly limit`,
        text:
          `The public "Enquire about availability" relay has refused an enquiry because more than ` +
          `${GLOBAL_HOURLY_LIMIT} were sent through the whole directory within an hour.\n\n` +
          `Genuine use is nothing like that, so this most likely means somebody is working through the ` +
          `directory. Enquiries are being refused until the hour is out; members are not being emailed.\n\n` +
          `Harbour logs every attempt with the target and a hash of the sender — People → Reports, or ask a ` +
          `developer to read directory_enquiries. This message is sent at most once an hour.`,
      });
    } catch (err) {
      console.error("[enquiry] failed to alert the office about the global cap", err);
    }
  }
  return false;
}

/**
 * An enquiry that could not reach who it was for (their address is refused)
 * goes to the office, so it is not lost and can be passed on. The visitor is
 * answered as usual: a different answer would say whose address is refused.
 * False when the office could not be sent it either.
 */
export async function passEnquiryToOffice(input: { meantFor: string; name: string; email: string; message: string }): Promise<boolean> {
  try {
    const { html, text } = relayEmail({
      heading: "An enquiry to pass on",
      facts: [{ label: "For", value: input.meantFor }, { label: "From", value: input.name }, { label: "Email", value: input.email }],
      message: input.message,
      note: "This did not reach them: their email address is refused. Please pass it on another way.",
    });
    const result = await sendEmail({ to: await getOfficeEmail(), replyTo: input.email, subject: `Enquiry to pass on from ${input.name}`, text, html });
    if (!result.ok) console.error("[enquiry] could not pass an enquiry to the office", result.reason);
    return result.ok;
  } catch (err) {
    console.error("[enquiry] could not pass an enquiry to the office", err);
    return false;
  }
}
