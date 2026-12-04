import type { APIRoute } from "astro";

import { baseUrl } from "../../../lib/env.js";
import { lookupResetToken, resendWelcome } from "../../../services/password-reset.js";
import { clientIp, consume } from "../../../services/rate-limit.js";

/**
 * "Send me a new link", from the expired welcome page.
 *
 * 🛑 THE ADDRESS IS NEVER TYPED. The spent token names the member, so this route
 * takes a token and nothing else, and the mail goes wherever it was always going
 * to go. Somebody holding a stranger's forwarded link learns nothing they did not
 * already have, and there is no field to point at an inbox of their choosing.
 */
export const prerender = false;

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData();
  const token = String(form.get("token") ?? "");
  const back = `/welcome/${encodeURIComponent(token)}`;

  // A welcome token only: any other purpose must not be turned into a ninety-day
  // password link.
  const lookup = await lookupResetToken(token, ["welcome"]);
  if (!lookup.member) return redirect(back, 303);

  // Two limits doing two jobs. The PER-MEMBER one is the real protection: it is
  // what stops an old forwarded link being used to pester one person's inbox,
  // and three a day is generous for somebody genuinely trying to get in.
  //
  // The per-IP one is only a backstop against a script, so it is deliberately
  // loose — at cut-over a university counselling service or an NHS trust can put
  // a dozen members behind one address, and locking that building out of the
  // recovery path would be a self-inflicted outage on the one day this flow has
  // to work. The per-member limit already caps what any of them can do.
  //
  // consume() returns TRUE for allowed. Both are counted before either is
  // judged — `||` would short-circuit and leave the second counter untouched.
  const memberOk = await consume(`welcome-resend:${lookup.member.id}`, 3, 24 * 60 * 60);
  const ipOk = await consume(`welcome-resend-ip:${clientIp(request)}`, 60, 60 * 60);
  if (memberOk && ipOk) await resendWelcome(lookup.member.id, { baseUrl: baseUrl() });

  // 🛑 NOT back to /welcome/<token>. Issuing the new link deleted the row this
  // token points at, so that page would answer "we don't recognise this link"
  // one redirect after telling the member it worked. And the confirmation is
  // identical whether or not the limit stopped the send, because a different
  // page for "you have had three already" confirms the address is live.
  return redirect("/welcome/sent", 303);
};
