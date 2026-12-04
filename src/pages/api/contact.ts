import type { APIRoute } from "astro";
import { contactSender } from "../../lib/contact-sender.js";
import { CONTACT_TOPICS, isRecipientKey, mailboxForRecipient, mailboxForTopic, recipientName } from "../../lib/contact-topics.js";
import { isSafeReturnPath } from "../../lib/site-routes.js";

import { sendEmail } from "../../services/email.js";
import { relayEmail } from "../../services/email-templates.js";
import { bookReviewsMailbox } from "../../services/contact-recipients.js";
import { getOfficeEmail } from "../../services/settings.js";
import { logContactMessage, type ContactOutcome } from "../../services/contact-messages.js";
import { clientIp, consume } from "../../services/rate-limit.js";

// Public "Get in touch" relay: a visitor's message to the Society's office, routed to
// the mailbox for their chosen topic with the visitor as reply-to (so the office
// replies straight to them). A reviewed relay like the directory/event enquiry
// forms — the CONTENT is the visitor's own message, not the Society's own copy, so it
// isn't a catalogued system email. Email is dormant until SES is configured; the
// message is still accepted in the meantime (the same dormant-but-wired pattern),
// so the moment the key lands this works with no further changes.
//
// 🛑 ONE RELAY, TWO FRONT DOORS. /contact posts a TOPIC — its
// routing dropdown, which is that page's framing — and a "Send us a message"
// block posts a RECIPIENT key plus the page to return to. Everything after that
// is shared: one honeypot, one rate limit, one log, one dormant-email rule. The
// alternative was a second endpoint for the block, and a second set of spam
// defences is always the weaker of the two.
export const prerender = false;

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// Topic → mailbox lives in lib/contact-topics.ts, so the <select> on /contact
// and this routing cannot drift apart: they key off the same exact strings,
// and a mismatch would send a whole category to the office inbox with nothing
// reporting it.

export const POST: APIRoute = async ({ request, redirect, clientAddress, locals }) => {
  const form = await request.formData();

  const topic = String(form.get("topic") ?? "").trim();
  const rawRecipient = String(form.get("recipient") ?? "").trim();
  const recipient = isRecipientKey(rawRecipient) ? rawRecipient : null;

  // Where the reader goes back to. A block on /bursary returns to /bursary; the
  // contact page has no `next` and keeps its own address and anchor. A crafted
  // value is refused rather than followed — see isSafeReturnPath.
  const rawNext = String(form.get("next") ?? "").trim();
  const fromBlock = recipient !== null && rawNext !== "" && isSafeReturnPath(rawNext);
  const path = fromBlock ? rawNext : "/contact";
  /**
   * 🛑 THE ANSWER NAMES WHICH FORM IT IS ANSWERING.
   *
   * A page may carry more than one of these — "write to Membership" and "write
   * to the journal" is an obvious contacts page — and with one shared anchor
   * they would share an HTML id AND both show the confirmation, so writing to
   * the journal would tell you your message to Membership was on its way too.
   * A fragment never reaches the server, so the recipient rides in the QUERY
   * and each block shows the banner only when it is the one that was used.
   */
  const anchor = fromBlock ? `send-a-message-${recipient}` : "contact-form";
  const query = (status: string) => (fromBlock ? `status=${status}&to=${recipient}` : `status=${status}`);
  const back = (status: string) => `${path}?${query(status)}#${anchor}`;

  const ip = clientIp(request, clientAddress);
  // 🛑 A SIGNED-IN MEMBER IS NOT ASKED WHO THEY ARE. Every form that posts here
  // (/contact, a "Send us a message" block, the wizard's last step) shows a
  // signed-in person a statement rather than two fields, and posts no name or
  // email: both come from the session's record (lib/contact-sender.ts).
  const { name, email } = contactSender(form, locals.member);
  // Logged against the mailbox it was AIMED at, including the outcomes refused
  // before we would otherwise resolve one.
  //
  // 🛑 A TOPIC RESOLVES TO ITS OWN RECIPIENT HERE TOO. This log is the one
  // record that answers "did that message go?", so it names the mailbox the
  // visitor chose, not the office for everything. Read from the same list the
  // routing reads, so the two cannot disagree; an unknown or edited topic still
  // falls back to the office, exactly as the routing does.
  const logged = recipient ?? CONTACT_TOPICS.find((t) => t.label === topic)?.recipient ?? "office";
  const log = (outcome: ContactOutcome) =>
    logContactMessage({ recipient: logged, outcome, sourcePath: path, senderEmail: email, senderIp: ip });

  // Honeypot: a hidden field humans never see but bots auto-fill. Pretend
  // success — and log it, because a rising honeypot count is the first sign
  // somebody has found a form worth working through.
  if (String(form.get("company") ?? "").trim() !== "") {
    await log("honeypot");
    return redirect(back("sent"), 303);
  }

  // Throttle by sender IP. ONE counter across both doors, deliberately: the
  // limit is "how much may one sender put into the Society's inboxes in an
  // hour", and a per-form counter would multiply the allowance by the number of
  // pages carrying a block.
  if (!(await consume(`contact:${ip}`, 5, 60 * 60))) {
    await log("rate_limited");
    return redirect(back("error"), 303);
  }

  const message = String(form.get("message") ?? "").trim();
  if (!name || !EMAIL_RE.test(email) || message.length < 5) {
    await log("invalid");
    return redirect(back("invalid"), 303);
  }

  // The general-enquiry address follows Settings → Society → Contact email; the
  // per-topic mailboxes (membership@, journal@, events@) are fixed. Book and
  // film reviews are the one recipient that is a person rather than a role
  // mailbox, so that address is resolved here too and never held in the
  // client-safe topic list (services/contact-recipients.ts).
  const office = await getOfficeEmail();
  const resolved = { office, reviews: bookReviewsMailbox() };
  const to = recipient ? mailboxForRecipient(recipient, resolved) : mailboxForTopic(topic, resolved);
  // What the office sees at the top of the message: the topic when there is
  // one, otherwise which page the block was on. "A message from the website"
  // with no clue which part of it is the thing that wastes somebody's morning.
  const via = recipient ? `${recipientName(recipient)} · sent from ${path}` : topic || "General enquiry";
  const { html, text } = relayEmail({
    heading: "An enquiry from the website",
    facts: [{ label: "From", value: name }, { label: "Email", value: email }, { label: "Topic", value: via }],
    message,
    note: `Reply to this email to answer ${name}.`,
  });
  const result = await sendEmail({
    to,
    replyTo: email,
    subject: `Website enquiry (${via}) from ${name}`,
    text,
    html,
  });

  // Delivered, or accepted while email is still dormant — either way the visitor
  // has done their part. Only a hard send error is surfaced.
  //
  // THE LOG IS NOT TOLD THE SAME THING: `sent` means delivered, and while SES is
  // dormant nothing was. Writing "sent" here would put deliveries nobody
  // received into the one record that has to be believed after cut-over.
  const dormant = !result.ok && result.reason === "not_configured";
  const ok = result.ok || dormant;
  await log(result.ok ? "sent" : dormant ? "email_dormant" : "send_failed");
  return redirect(back(ok ? "sent" : "error"), 303);
};
