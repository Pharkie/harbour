import type { APIRoute } from "astro";

import { contactSender } from "../../../../lib/contact-sender.js";
import { passEnquiryToOffice } from "../../../../services/directory-enquiries.js";
import { sendEmail } from "../../../../services/email.js";
import { relayEmail } from "../../../../services/email-templates.js";
import { getEventOrganisers } from "../../../../services/events.js";
import { clientIp, consume } from "../../../../services/rate-limit.js";

// Public "contact the organiser" relay for events that switch it on (e.g. the
// conference). Mirrors the directory enquiry: the organisers emailed with the
// enquirer as reply-to — their addresses stay private.
//
// 🛑 EVERY ORGANISER, ON ONE MESSAGE. An event can have several organisers, and
// an enquiry reaches all of them: one message rather than one each so they can
// see who else has it, and whoever answers can copy the rest. Email is dormant
// until keys are set; the enquiry is still accepted (consistent dormant pattern).
export const prerender = false;

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export const POST: APIRoute = async ({ params, request, redirect, clientAddress, locals }) => {
  const id = params.id ?? "";
  const form = await request.formData();
  const slug = String(form.get("slug") ?? "");
  const back = (status: string) => `/events/${encodeURIComponent(slug)}?enquiry=${status}#contact`;

  // Honeypot: hidden field humans never see; bots fill it. Pretend success.
  if (String(form.get("company") ?? "").trim() !== "") return redirect(back("sent"), 303);

  // Throttle: per IP and per organiser (same shape as the directory relay) so
  // the form can't be turned into a mailer aimed at an organiser once SES is live.
  const ipOk = await consume(`event-enquire:${clientIp(request, clientAddress)}`, 5, 60 * 60);
  const targetOk = await consume(`event-enquire-to:${id}`, 20, 60 * 60);
  if (!ipOk || !targetOk) return redirect(back("sent"), 303); // silent — no signal to abusers

  // A signed-in enquirer is shown their name and email rather than asked for
  // them, so those come from the session (lib/contact-sender.ts).
  const { name, email } = contactSender(form, locals.member);
  const message = String(form.get("message") ?? "").trim();
  if (!name || !EMAIL_RE.test(email) || message.length < 5) return redirect(back("invalid"), 303);

  const organisers = await getEventOrganisers(id);
  if (organisers.length === 0) return redirect(back("error"), 303);

  const { html, text } = relayEmail({
    heading: "An enquiry about an event you organise",
    facts: [{ label: "From", value: name }, { label: "Email", value: email }],
    message,
    note: "Reply to this email to answer them.",
  });
  const result = await sendEmail({
    to: organisers.map((o) => o.email),
    replyTo: email,
    subject: `Event enquiry from ${name}`,
    text,
    html,
  });
  // Any organiser the message did not reach: the office is sent it too.
  const missed = result.ok ? (result.dropped ?? []) : result.cause === "rejected" ? organisers.map((o) => o.email.toLowerCase()) : [];
  if (missed.length) {
    const names = organisers.filter((o) => missed.includes(o.email.trim().toLowerCase())).map((o) => o.email).join(", ");
    const passed = await passEnquiryToOffice({ meantFor: names, name, email, message });
    if (!passed && !result.ok) return redirect(back("error"), 303);
  }
  return redirect(back("sent"), 303);
};
