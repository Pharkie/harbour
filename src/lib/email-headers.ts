// Text that goes into an email HEADER: the subject, and the display name in a
// From or Reply-To. Pure, so the transport (services/ses.ts) and the From
// builders (lib/email-senders.ts, services/settings.ts) write headers one way.
//
// 🛑 A HEADER IS ONE LINE. A visitor's name reaches the subject of the contact
// and enquiry relays, and a form field posted by hand can carry CR or LF: left
// in, that ends the header and starts another (`Bcc:`), or SES refuses the
// message and the relay is lost. Every control character becomes a space.

// eslint-disable-next-line no-control-regex -- control characters are what this removes.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;

/** One header line: control characters (CR and LF above all) become a space. */
export const headerText = (s: string): string => s.replace(CONTROL, " ").trim();

/** RFC 5322 "specials": a display name holding any of these must be quoted. */
const SPECIALS = /[()<>[\]:;@\\,."]/;

/**
 * A mailbox header, `Name <address>`. A name with a comma or another special is
 * quoted: unquoted, "Society, the office <noreply@…>" reads as two mailboxes and
 * SES refuses every message sent from it.
 */
export function mailboxHeader(name: string, address: string): string {
  const display = headerText(name);
  const addr = headerText(address);
  if (!display) return addr;
  const phrase = SPECIALS.test(display) ? `"${display.replace(/(["\\])/g, "\\$1")}"` : display;
  return `${phrase} <${addr}>`;
}
