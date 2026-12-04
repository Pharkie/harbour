import { createHash } from "node:crypto";

import { db } from "../db/client.js";
import { contactMessages } from "../db/schema/index.js";

/**
 * What became of a message sent through the public contact relay — the contact
 * page, or a "Send us a message" block on any page.
 *
 * The relay had no log at all. That was tolerable while the form lived on one
 * page; the page editor can now put one anywhere, so "did that message go?" and
 * "is somebody working through the site?" are questions the Society will ask
 * and nothing could answer. Its sibling, the directory enquiry relay, has kept
 * exactly this record since it shipped — same outcomes, same hashes — so this
 * is that pattern applied to the second public relay rather than a new idea.
 *
 * 🛑 `sent` MEANS DELIVERED. While SES is dormant the relay still accepts the
 * message — the visitor has done their part — but nothing leaves the building,
 * and recording that as `sent` would put deliveries nobody received into the
 * one record that exists to be believed after cut-over. `email_dormant` is that
 * case, kept separate so the two can never be confused.
 */
export type ContactOutcome = "sent" | "email_dormant" | "rate_limited" | "honeypot" | "invalid" | "send_failed";

/** One-way, and unsalted on purpose: the office needs to see that the SAME
 *  sender is hitting many pages, which needs equality across rows. It never
 *  needs to read the address back. Identical to directory-enquiries.ts, and
 *  deliberately so — one hashing rule, so the two logs can be read together. */
const digest = (v: string): string | null => (v.trim() ? createHash("sha256").update(v.trim().toLowerCase()).digest("hex") : null);

/**
 * Record that a message was attempted, and how it ended.
 *
 * Never throws: a failure to write the log must not stop a legitimate message
 * reaching the Society, and must not tell a prober that anything happened.
 */
export async function logContactMessage(input: {
  recipient: string;
  outcome: ContactOutcome;
  sourcePath?: string | null;
  senderEmail?: string;
  senderIp?: string;
}): Promise<void> {
  try {
    await db.insert(contactMessages).values({
      recipient: input.recipient,
      outcome: input.outcome,
      sourcePath: input.sourcePath ?? null,
      senderEmailSha256: digest(input.senderEmail ?? ""),
      senderIpSha256: digest(input.senderIp ?? ""),
    });
  } catch (err) {
    console.error("[contact] failed to log", err);
  }
}
