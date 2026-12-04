// The role mailboxes a campaign may be sent "from". A fixed allowlist (not free
// text) so the office can pick the right identity without any risk of an
// arbitrary or spoofable From. All are on the verified sending domain, so SES
// can send from any of them once the domain is set up.
//
// Addresses and the From header derive from lib/org.ts — the organisation's
// name and domain live there, not here.

import { mailboxHeader } from "./email-headers.js";
import { ORG_NAME, ORG_SHORT_NAME, mailbox } from "./org.js";

export type EmailSender = { address: string; label: string };

/** The address a campaign sends from when no role mailbox is chosen. Shown in the
 *  composer's From dropdown (with its address, like the named mailboxes) so the
 *  default is never a mystery. ses.ts derives its FROM header from this, so the
 *  two can't drift. Mirrors the address in EMAIL_FROM. */
export const DEFAULT_SENDER: EmailSender = { address: mailbox("noreply"), label: `${ORG_SHORT_NAME} no-reply` };
/**
 * The last-resort From, used only when there is no settings row and no
 * EMAIL_FROM. The display name is the SOCIETY, not "Harbour": Harbour is the
 * internal name of the platform and no member has ever heard it, so an email
 * arriving From "Harbour" reads as a stranger. Every named mailbox already used
 * ORG_NAME via senderHeader(); this one line disagreed with all of them.
 */
export const DEFAULT_FROM_HEADER = mailboxHeader(ORG_NAME, DEFAULT_SENDER.address);

/** The default sender is first. Add a mailbox here to offer it in the composer. */
export const EMAIL_SENDERS: EmailSender[] = [
  { address: mailbox("info"), label: `${ORG_SHORT_NAME} (general)` },
  { address: mailbox("events"), label: "Events" },
  { address: mailbox("membership"), label: "Membership" },
  { address: mailbox("journal"), label: "Journal" },
  { address: mailbox("chair"), label: "Chair" },
];

export const isAllowedSender = (address: string): boolean => EMAIL_SENDERS.some((s) => s.address === address);

/** The RFC 5322 From header for a chosen mailbox: "<Organisation name> <addr>". */
export const senderHeader = (address: string): string => mailboxHeader(ORG_NAME, address);
