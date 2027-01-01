import { isEmailAddress } from "./email-address.js";
import { env } from "./env.js";

/**
 * EMAIL_REDIRECT_TO: send every message to chosen addresses instead of to the
 * people it is addressed to.
 *
 * ── WHY IT EXISTS ───────────────────────────────────────────────────────────
 * SES has production access, so every member is reachable, and on a beta this
 * redirect is the only thing between a test and the membership. The kill
 * switch (EMAIL_SENDING_ENABLED) has two positions and neither is the one UAT
 * needs: OFF proves nothing about SES, and ON mails members. This is the
 * third: mail really leaves, through the real chain, and lands in a tester's
 * inbox.
 *
 * ── WHAT IT DOES ────────────────────────────────────────────────────────────
 * Set it to a comma-separated list of addresses. Then, for EVERY outbound
 * message:
 *   · To/Cc/Bcc are replaced by that list — ONE message per original message,
 *     not one per original recipient;
 *   · the subject is prefixed with who it was for, `[→ paula@example.org] …`;
 *   · a line at the top of the body (text and html alike) says where it would
 *     have gone.
 * Unset, nothing here touches anything. Its sibling, EMAIL_ONLY_TO=staff
 * (lib/email-only-to.ts), delivers to staff alone; set together, nothing sends.
 *
 * ── WHERE IT IS APPLIED, AND WHY NOT WHERE YOU WOULD EXPECT ─────────────────
 * At the TRANSPORT — `sendSes()` in services/ses.ts — and not at `sendEmail()`
 * in services/email.ts, which is the chokepoint for *transactional* mail only.
 * Three files call `sendSes` directly and are allowlisted to
 * (tests/unit/email-chokepoint.test.ts): campaigns-preview.ts for the admin
 * test send, campaigns-send.ts for `drainCampaign`, and system-emails.ts for its
 * own test send. `drainCampaign` is the BULK path, the one that writes to every member
 * on the list, so a redirect above `sendSes` would leave the largest send in
 * the platform pointed at real members. The transport is the one place
 * nothing routes around.
 *
 * 🛑 Everything below is PURE except `redirectTargets()`. It holds no client and
 * no fetch: this file cannot send, and cannot stop a send.
 */

/** How many intended recipients the subject prefix names before it gives up and
 *  counts the rest. A subject is a line in a list, not a distribution list. */
const SUBJECT_NAMES = 3;

export type RedirectableMessage = {
  to: string[];
  /** Neither of these exists in the send path today — `SesMessage` carries `to`
   *  alone. They are handled anyway so that adding a Cc later cannot add a
   *  recipient the redirect does not cover: the rewrite is total over the
   *  Destination `sendSes` builds, and stays total by construction. */
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string;
  listUnsubscribe?: string;
};

/**
 * Parse the variable's value into addresses.
 *
 * Split on commas, semicolons and whitespace, because those are the three ways
 * a person pastes a list of addresses, and validated with the SHARED rule —
 * `isEmailAddress`, the same one the send gate and every form in the product
 * asks. A typo'd entry is DROPPED rather than passed to SES, which would reject
 * the whole message and take the good addresses with it.
 */
export function parseRedirectList(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const out = new Set<string>();
  for (const part of raw.split(/[,;\s]+/)) {
    const addr = part.trim().toLowerCase();
    if (isEmailAddress(addr)) out.add(addr);
  }
  return [...out];
}

/** The addresses every message is being sent to instead, or `[]` when the
 *  variable is unset (the normal state, and production's only legal one). */
export const redirectTargets = (): string[] => parseRedirectList(env("EMAIL_REDIRECT_TO"));

/**
 * What to write on a `member_communications` / `email_recipients` row so the
 * office's timeline cannot claim a member was written to when they were not.
 * `null` when nothing is being diverted, which is what the column stores for
 * every ordinary row.
 */
export const redirectStamp = (): string | null => {
  const targets = redirectTargets();
  return targets.length > 0 ? targets.join(", ") : null;
};

/** `[→ a@example.org, c@example.org +2 more]` — who the message was really for. */
export function redirectSubjectPrefix(intended: string[]): string {
  if (intended.length === 0) return "[→ no recipients]";
  const named = intended.slice(0, SUBJECT_NAMES).join(", ");
  const rest = intended.length - SUBJECT_NAMES;
  return `[→ ${named}${rest > 0 ? ` +${rest} more` : ""}]`;
}

/** The sentence at the top of the body. One string, used by both the text and
 *  the html rewrite, so the two can never say different things. */
export function redirectBodyLine(intended: string[], targets: string[]): string {
  const who = intended.length > 0 ? intended.join(", ") : "nobody (the message had no recipients)";
  return `[Redirected] Harbour addressed this to ${who}. EMAIL_REDIRECT_TO is set to ${targets.join(", ")}, so it came here instead and the real recipient received nothing.`;
}

/** Where the banner goes in a rendered email: just inside <body>, if there is
 *  one. Prepending to the document would put text before <!doctype html>, which
 *  some clients render and others swallow. */
function withHtmlBanner(html: string, line: string): string {
  const banner = `<div style="margin:0;padding:12px 16px;background:#fff3cd;border-bottom:2px solid #b8860b;color:#3a2f00;font:14px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">${escapeHtml(line)}</div>`;
  const body = /<body[^>]*>/i.exec(html);
  if (body?.index !== undefined) {
    const at = body.index + body[0].length;
    return html.slice(0, at) + banner + html.slice(at);
  }
  return banner + html;
}

/** Local, because lib/ must not import a service and the one in
 *  email-templates.ts is a service. Four entities, the ones that matter in an
 *  attribute-free text node plus the quote. */
const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The rewrite. Pure: give it a message and the targets, get the message that
 * should actually go on the wire.
 *
 * 🛑 `targets` is a PARAMETER rather than read from the environment here,
 * because that is what makes this testable without touching `process.env` and
 * what makes the caller's decision to redirect visible at the call site.
 * `redirectTargets()` is the one impure function in the file.
 */
export function applyEmailRedirect<T extends RedirectableMessage>(msg: T, targets: string[]): T {
  if (targets.length === 0) return msg;
  // Everyone the message was addressed to, in the order To → Cc → Bcc, deduped:
  // the subject names them and the body line lists them, and a Cc'd address the
  // tester cannot see named is the whole point of the exercise.
  const intended = [...new Set([...msg.to, ...(msg.cc ?? []), ...(msg.bcc ?? [])])];
  const line = redirectBodyLine(intended, targets);
  const rewritten: T = {
    ...msg,
    to: targets,
    subject: `${redirectSubjectPrefix(intended)} ${msg.subject}`,
    text: `${line}\n\n${msg.text}`,
    ...(msg.html !== undefined ? { html: withHtmlBanner(msg.html, line) } : {}),
  };
  // Deleted rather than emptied: an empty CcAddresses array is a field SES has
  // to parse, and the point is that these carry nobody.
  delete rewritten.cc;
  delete rewritten.bcc;
  // The mail app's Unsubscribe button would be the tester's tap and the real
  // member's opt-out, so the headers go unsent.
  delete rewritten.listUnsubscribe;
  return rewritten;
}

/**
 * The one loud line, for the log at startup and for `email:check`'s row.
 *
 * 🛑 IT NAMES THE CONSEQUENCE, NOT THE SETTING. "EMAIL_REDIRECT_TO is set" is a
 * fact about a variable; "members receive nothing" is what somebody reading a
 * log needs to know.
 */
export const redirectWarning = (targets: string[]): string =>
  `EMAIL_REDIRECT_TO is set: every outbound message goes to ${targets.join(", ")}; members receive nothing.`;
