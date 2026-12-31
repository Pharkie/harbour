import type { APIRoute } from "astro";

import { baseUrl } from "../../../../lib/env.js";
import { isEmailConfigured } from "../../../../services/email.js";
import { sendAddressConfirm } from "../../../../services/email-change.js";
import { resendVerify } from "../../../../services/free-year.js";
import { lookupResetToken } from "../../../../services/password-reset.js";
import { clientIp, consume } from "../../../../services/rate-limit.js";

/**
 * "Send me a new link", from the expired confirmation page.
 *
 * 🛑 THE ADDRESS IS NEVER TYPED. The spent token names the applicant, so this
 * route takes a token and nothing else and the mail goes wherever it was always
 * going to go — the rule `/api/welcome/resend` sets out, and this is its twin.
 */
export const prerender = false;

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData();
  const token = String(form.get("token") ?? "");

  // A live reset or welcome token must not be turned into a verification link:
  // the purposes are separate doors and this route opens exactly one of them.
  const lookup = await lookupResetToken(token, ["verify", "confirm-address"]);
  if (!lookup.member) return redirect("/join/check-your-email", 303);
  const officeLink = lookup.purpose === "confirm-address";

  // Both counted before either is judged — `||` would short-circuit and leave
  // the second counter untouched. The per-member limit is the real protection
  // against an old forwarded link being used to pester one inbox; the per-IP one
  // is a loose backstop, because a training institution can put a dozen students
  // behind one address.
  const memberOk = await consume(`verify-resend:${lookup.member.id}`, 3, 24 * 60 * 60);
  const ipOk = await consume(`verify-resend-ip:${clientIp(request)}`, 60, 60 * 60);
  // The office's link is sent again only for one that expired unused.
  if (officeLink) {
    if (lookup.state === "expired" && memberOk && ipOk) await sendAddressConfirm(lookup.member.id);
    return redirect("/welcome/sent", 303);
  }
  const path = memberOk && ipOk ? await resendVerify(lookup.member.id, { baseUrl: baseUrl(), spentToken: token }) : null;

  // 🛑 NOT back to /verify-email/<token>: issuing the new link deleted the row
  // this token points at, so that page would answer "we don't recognise this
  // link" one redirect after telling the applicant it worked. And the
  // confirmation is identical whether or not the limit stopped the send —
  // a different page for "you have had three already" confirms the address is
  // live. See api/membership/join.ts for the dormant-SES branch.
  if (path && !isEmailConfigured()) return redirect(`/join/check-your-email?verify=${encodeURIComponent(path)}`, 303);
  return redirect("/join/check-your-email", 303);
};
