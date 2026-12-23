import type { APIRoute } from "astro";

import { contactSender } from "../../../../lib/contact-sender.js";
import { getEnquiryRecipient } from "../../../../services/directory.js";
import { sendEmail } from "../../../../services/email.js";
import { relayEmail } from "../../../../services/email-templates.js";
import { clientIp, consume } from "../../../../services/rate-limit.js";
import { consumeGlobalAllowance, logEnquiry, passEnquiryToOffice, PER_SENDER_HOURLY_LIMIT, PER_TARGET_HOURLY_LIMIT } from "../../../../services/directory-enquiries.js";

// Public enquiry relay: a prospective client asks a listed therapist about
// availability. We email the therapist with the enquirer as reply-to — their
// address stays private and the Society never brokers a booking. When SES is not
// configured an enquiry is still accepted, like the other dormant-but-wired
// flows.
export const prerender = false;

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const back = (slug: string, status: string) => `/find-a-therapist/${slug}?enquiry=${status}#enquire`;

export const POST: APIRoute = async ({ params, request, redirect, clientAddress, locals }) => {
  const slug = params.slug ?? "";
  const form = await request.formData();

  const ip = clientIp(request, clientAddress);
  // A signed-in enquirer is shown their name and email rather than asked for
  // them, so those come from the session (lib/contact-sender.ts).
  const { name, email } = contactSender(form, locals.member);
  // Resolved up front so every outcome can be logged against the member it was
  // aimed at — including the ones refused before we would otherwise look.
  const recipient = await getEnquiryRecipient(slug);
  const log = (outcome: Parameters<typeof logEnquiry>[0]["outcome"]) =>
    logEnquiry({ memberId: recipient?.id ?? null, outcome, senderEmail: email, senderIp: ip });

  // Honeypot: a hidden field people never see but bots auto-fill. Pretend
  // success and send nothing — and log it, because a rising honeypot count is
  // the earliest sign somebody is working through the directory.
  if (String(form.get("company") ?? "").trim() !== "") {
    await log("honeypot");
    return redirect(back(slug, "sent"), 303);
  }

  const ipOk = await consume(`enquire:${ip}`, PER_SENDER_HOURLY_LIMIT, 60 * 60);
  const targetOk = await consume(`enquire-to:${slug}`, PER_TARGET_HOURLY_LIMIT, 60 * 60);
  if (!ipOk || !targetOk) {
    await log("rate_limited");
    return redirect(back(slug, "error"), 303);
  }

  const message = String(form.get("message") ?? "").trim();
  if (!name || !EMAIL_RE.test(email) || message.length < 5) {
    await log("invalid");
    return redirect(back(slug, "invalid"), 303);
  }

  if (!recipient) {
    await log("no_recipient");
    return redirect(back(slug, "error"), 303);
  }

  // 🛑 THE GLOBAL CAP IS THE ONE THAT MATTERS. Per-sender and per-target limits
  // do nothing against the actual threat — somebody contacting EVERY therapist
  // once, from rented addresses, with a model that reads the form better than
  // the honeypot hides. See services/directory-enquiries.ts.
  //
  // 🛑 IT IS SPENT ONLY ON AN ENQUIRY THAT WOULD EMAIL A THERAPIST: valid, and
  // aimed at a listed member. Spent any earlier, five junk posts an hour to a
  // made-up address would switch enquiries off for everybody and send the
  // office its sweep alert, with no therapist contacted at all.
  if (!(await consumeGlobalAllowance())) {
    await log("rate_limited");
    return redirect(back(slug, "error"), 303);
  }

  const { html, text } = relayEmail({
    heading: "An enquiry from Find a therapist",
    facts: [{ label: "From", value: name }, { label: "Email", value: email }],
    message,
    note: "Reply to this email to answer them. We don’t handle bookings.",
  });
  const result = await sendEmail({
    to: recipient.email,
    replyTo: email,
    subject: `Find a therapist enquiry from ${name}`,
    text,
    html,
  });

  // The visitor is told the same thing either way — they have done their part,
  // and a dormant mailer is not their problem. THE LOG IS NOT TOLD THE SAME
  // THING: `sent` means delivered, and while SES is dormant nothing was. Writing
  // "sent" here would inflate a member's own count and put deliveries that never
  // happened into the abuse record, which is the evidence the log exists for.
  const dormant = !result.ok && result.reason === "not_configured";
  const refused = !result.ok && result.cause === "rejected";
  const ok = result.ok || dormant || (refused && (await passEnquiryToOffice({ meantFor: `${recipient.first} ${recipient.last}`.trim(), name, email, message })));
  await log(result.ok ? "sent" : dormant ? "email_dormant" : "send_failed");
  return redirect(back(slug, ok ? "sent" : "error"), 303);
};
