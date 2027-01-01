import { isEmailAddress } from "../lib/email-address.js";
import { env } from "../lib/env.js";

import { isSendingEnabled, isSesConfigured, sendSes, type EmailAttachment, type SesFailure } from "./ses.js";

// Transactional email: receipts, password resets, supervisor-confirmation
// links, registration-officer decisions, purchase access. Delivery goes through
// Amazon SES (services/ses.ts), the same sender as campaigns, and there is no
// second provider. This wrapper normalises and validates recipients. Until AWS
// creds are present AND EMAIL_SENDING_ENABLED=true (the kill switch, enforced in
// `sendSes` so every path obeys it), sendEmail() returns { ok:false,
// reason:"not_configured" }, and a caller writes no member_communications row
// for it: a row there is an email somebody received.
//
// 🛑 THE REDIRECT IS NOT HERE, ON PURPOSE, AND NEITHER IS STAFF-ONLY.
// `EMAIL_REDIRECT_TO` and `EMAIL_ONLY_TO` are applied in services/ses.ts, at the
// transport, because campaigns.ts's `drainCampaign`, the bulk send, calls
// `sendSes` directly. Either one here would cover every send except the
// largest. lib/email-redirect.ts and lib/email-only-to.ts have the reasoning.

const REPLY_TO = env("EMAIL_REPLY_TO");

// Kill switch: delivery stays off until EMAIL_SENDING_ENABLED=true; AWS creds
// alone are not enough. Read in services/ses.ts, where `sendSes` enforces it
// for every path.

/** True only when sending is enabled AND SES is configured. Off by default so
 *  nothing leaves Harbour by accident.
 *
 *  🛑 STILL TRUE WHILE MAIL IS REDIRECTED (EMAIL_REDIRECT_TO, see
 *  lib/email-redirect.ts) OR STAFF-ONLY (EMAIL_ONLY_TO, lib/email-only-to.ts).
 *  Mail really leaves; only where it lands, or whether it reaches a non-staff
 *  member, changes. False while the two are set together.
 *  False here would stop every send and tell a UAT tester "Couldn't send"
 *  about the message they are holding in their hand. */
export const isEmailConfigured = (): boolean => isSendingEnabled() && isSesConfigured();

export type EmailMessage = { to: string | string[]; subject: string; text: string; html?: string; replyTo?: string; from?: string; attachments?: EmailAttachment[]; listUnsubscribe?: string };
export type SendResult =
  /** `withheld`: EMAIL_ONLY_TO let none of its recipients through (staff, or
   *  a list of addresses), so nothing left (services/ses.ts). */
  /** `dropped`: recipients on the do-not-email list, left off while the rest
   *  were sent to. A caller with several recipients must not report that as
   *  having reached them all. */
  | { ok: true; id: string; withheld?: true; dropped?: string[] }
  | {
      ok: false;
      reason: "not_configured" | "no_recipients" | "error";
      detail?: string;
      /** For `reason: "error"`, WHICH kind of SES failure it was — so a bulk
       *  sender can tell a throttle (retry, slower) from a rejection (this
       *  message will never be accepted). See services/ses.ts `SesFailure`.
       *  Left off the other two reasons, which SES was never asked about. */
      cause?: SesFailure;
      /** It failed before SES was asked (services/ses.ts). */
      neverLeft?: true;
    };

/**
 * Pure: normalise and validate a recipient list: trim, lower-case, dedupe, and
 * drop anything that isn't plausibly an address. Exported for unit tests.
 *
 * 🛑 The rule is `lib/email-address.ts` and MUST NOT be re-typed here. This is
 * the one check that actually posts mail, so it may not be looser than the forms.
 */
export function normaliseRecipients(to: string | string[]): string[] {
  const list = Array.isArray(to) ? to : [to];
  const seen = new Set<string>();
  for (const raw of list) {
    const addr = String(raw ?? "").trim().toLowerCase();
    if (isEmailAddress(addr)) seen.add(addr);
  }
  return [...seen];
}

/** True when a transient error proves nothing left: the name did not resolve, or
 *  nothing accepted the connection. Bun's own words for both (the app runs on
 *  Bun), anchored so an answer from SES never matches. A timeout or a reset may
 *  follow an accepted message, so neither is here. */
const neverConnected = (detail: string | undefined): boolean => /^(Unable to connect\.|getaddrinfo (ENOTFOUND|EAI_AGAIN)\b|connect ECONNREFUSED\b)/.test(detail ?? "");

/**
 * True only when a failed send certainly did not leave. `transient` is not one
 * unless nothing was ever connected: SES may accept a message and answer after
 * our timeout, so the person can hold that email, and whatever it carries (a
 * password link) has to keep working.
 */
export function surelyNotSent(result: SendResult): boolean {
  if (result.ok) return false;
  if (result.reason !== "error" || result.neverLeft) return true;
  if (result.cause === "transient") return neverConnected(result.detail);
  return result.cause === "rejected" || result.cause === "throttled" || result.cause === "not_configured";
}

/**
 * Send one transactional email via SES. Never throws — returns a result the
 * caller can fold into its own outcome (delivery is best-effort; a caller logs
 * the communication only when this succeeds).
 */
export async function sendEmail(msg: EmailMessage): Promise<SendResult> {
  if (!isEmailConfigured()) return { ok: false, reason: "not_configured" };
  const to = normaliseRecipients(msg.to);
  if (!to.length) return { ok: false, reason: "no_recipients" };
  const reply = msg.replyTo ?? REPLY_TO ?? undefined;
  // The From the office set in Emails → Email settings, unless this message names
  // its own (a campaign's chosen role mailbox). Imported lazily to keep this
  // module's import graph free of the settings/db chain for callers that never
  // send.
  let from = msg.from;
  if (!from) {
    const { configuredSenderHeader } = await import("./settings.js");
    from = (await configuredSenderHeader()) ?? undefined;
  }
  const res = await sendSes({ to, subject: msg.subject, text: msg.text, ...(msg.html ? { html: msg.html } : {}), ...(reply ? { replyTo: reply } : {}), ...(from ? { from } : {}), ...(msg.attachments?.length ? { attachments: msg.attachments } : {}), ...(msg.listUnsubscribe ? { listUnsubscribe: msg.listUnsubscribe } : {}) });
  if (res.ok) return { ok: true, id: res.messageId, ...(res.withheld ? { withheld: true as const } : {}), ...(res.dropped ? { dropped: res.dropped } : {}) };
  if (res.reason === "not_configured") return { ok: false, reason: "not_configured" };
  return { ok: false, reason: "error", detail: res.detail, cause: res.reason, ...(res.neverLeft ? { neverLeft: true as const } : {}) };
}
