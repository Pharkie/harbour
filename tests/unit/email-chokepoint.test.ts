import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// STRUCTURAL GUARANTEE (the answer to "can a system email bypass the catalogue?").
//
// Every automated / transactional member email must go through sendSystemEmail()
// (services/system-emails.ts), whose copy is always the editable + previewable
// catalogue entry. Marketing campaigns are the one deliberate arbitrary-content
// path (services/campaigns.ts). So the two RAW transports must not be called from
// anywhere else — this test greps the source and fails CI if they are, which is
// what turns the "convention" into an enforced invariant.
//
// Adding a new system email? Add a SystemEmailKey (forces a catalogue entry) and
// send it with sendSystemEmail — do NOT reach for sendEmail/sendSes. If you have a
// genuinely new reviewed exception (like the enquiry relays below), add it here
// with a comment saying why it is exempt.
//
// 🛑 THE OTHER HALF OF THE GUARANTEE IS NEXT DOOR. This file fixes WHO may call
// the raw transports. `tests/unit/email-redirect.test.ts` fixes what sendSes
// DOES with what it is given — EMAIL_REDIRECT_TO is applied to every field of
// the SES request — and that no file reaches the SES endpoint around it. That is
// why an addition to the sendSes allowlist below is not a redirect hole: the
// rewrite lives inside sendSes, beneath every caller on it.

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

// Files allowed to call sendSes() — the low-level SES transport.
const ALLOW_SEND_SES = new Set([
  "services/ses.ts", // defines it
  "services/email.ts", // the transactional wrapper
  "services/campaigns-send.ts", // marketing: arbitrary content by design (separate path)
  "services/campaigns-preview.ts", // the campaign test send
  "services/system-emails.ts", // the admin test-send + the sendSystemEmail chokepoint
]);

// Files allowed to call sendEmail() — the transactional wrapper.
const ALLOW_SEND_EMAIL = new Set([
  "services/email-resend.ts", // sends again a system email already rendered, unchanged
  "services/email.ts", // defines it
  "services/system-emails.ts", // sendSystemEmail — THE chokepoint for catalogued mail
  "services/event-reminders.ts", // event mail is code-templated (join details); no editable copy
  // Reviewed relay exceptions: the CONTENT is a third party's own message and the
  // reply-to is the enquirer, not the Society's copy — so a catalogue entry doesn't apply.
  "pages/api/directory/[slug]/enquire.ts", // therapist availability enquiry relay
  "pages/api/events/[id]/enquire.ts", // event "contact the organiser" relay
  "pages/api/contact.ts", // "Get in touch" office enquiry relay
  // Reviewed operational exception. This one is NOT a relay:
  // it is Harbour telling the OFFICE that the directory enquiry relay has hit
  // its global hourly cap, i.e. that somebody appears to be working through the
  // directory. It is deliberately not a catalogue entry, because the catalogue
  // is member-facing copy the office previews and rewords, and every one of its
  // keys is mail a MEMBER receives. An internal alarm listed among "emails
  // members get" would misdescribe both. It carries no member data — just the
  // limit, and where to look.
  "services/directory-enquiries.ts", // global-cap alert to the office
  // Reviewed exception: the person record's "Send a message"
  // box. Like the relays above, the CONTENT is a human's own words — one staff
  // member writing to one member — so there is nothing for the catalogue to hold
  // and nothing for the office to preview. Unlike a campaign it is one recipient
  // and transactional. Bulk email is still campaigns-only.
  "services/communications.ts", // staff's one-off note to one member
  // 🛑 THE ATTENDEE LIST IS NOT AN EXCEPTION, and must not become one on its
  // own. An event has no venue contact, a send to one would be written down
  // nowhere, and nobody has decided what a venue is told (§95). If the office
  // asks for it, it arrives with `venue_email`, a fixed template and a log line
  // — at which point it has reusable copy and belongs in the CATALOGUE, not on
  // this list.
]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|astro)$/.test(name)) out.push(p);
  }
  return out;
}

/**
 * 🛑 COMMENTS STRIPPED FIRST, because a file that TALKS about the send path is
 * not a file that sends. `src/lib/email-redirect.ts` — the EMAIL_REDIRECT_TO
 * rewrite, which holds no client at all — writes "`sendSes()` in
 * services/ses.ts" in its own docstring. The alternatives are to put a
 * non-caller on the allowlist (which would then never notice if it became one)
 * or to write worse comments; stripping is neither. Same treatment as
 * `tests/unit/email.service.test.ts` gives services/email.ts.
 */
const decomment = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const FILES = walk(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join("/"), src: decomment(readFileSync(p, "utf8")) }));

/** Files that call `name(` but aren't on the allowlist. `\bname\s*\(` doesn't
 *  match longer identifiers (sendSystemEmail, resolveSystemEmail). */
function offenders(name: string, allow: Set<string>): string[] {
  const call = new RegExp(`\\b${name}\\s*\\(`);
  return FILES.filter((f) => call.test(f.src) && !allow.has(f.rel)).map((f) => f.rel);
}

describe("email chokepoint", () => {
  it("only allowlisted files call sendSes() directly", () => {
    expect(offenders("sendSes", ALLOW_SEND_SES)).toEqual([]);
  });

  it("only allowlisted files call sendEmail() directly", () => {
    expect(offenders("sendEmail", ALLOW_SEND_EMAIL)).toEqual([]);
  });
});
