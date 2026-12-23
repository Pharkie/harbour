import type { APIRoute } from "astro";

import { enqueueAddressRequest } from "../../../services/jobs.js";
import { emailWithoutPassword, linkRequestsSpent } from "../../../services/password-reset.js";
import { clientIp, consume } from "../../../services/rate-limit.js";
import { turnstileCheck } from "../../../services/sign-in-guard.js";
import { trustedOrigin } from "../../../lib/allowed-hosts.js";

// Request a password-reset link. Form POST. Always redirects to the same
// "if it exists, we've sent a link" state — no account enumeration. Limited to
// 5 requests / 15 min per IP; over the limit we still redirect identically but
// silently skip the send (no enumeration signal, no reset-email spam). The
// lookup and the send run on the job queue, so a known address is answered as
// fast as an unknown one; `requestPasswordReset` adds a per-person limit.
// Somebody signed in with no password is sent theirs at the address on their
// record, whatever the request says, and is told when a limit stops it: the
// answer is about their own account, so there is nothing to give away.
export const prerender = false;

export const POST: APIRoute = async ({ request, url, redirect, clientAddress, locals }) => {
  const form = await request.formData();
  // With Turnstile set up (services/sign-in-guard.ts) a reset request passes the same check
  // as a sign-in. A failed check says so, and sends nothing: unlike an unknown
  // address, it leaks nothing about who is a member.
  const ip = clientIp(request, clientAddress);
  if ((await turnstileCheck(form, ip, "password-reset")) === "fail") {
    return redirect("/forgot-password?error=check", 303);
  }
  const own = locals?.member ? await emailWithoutPassword(locals.member.id) : null;
  const email = own ?? String(form.get("email") ?? "");
  // The signed-in form has no email box, so a session that ended while it was
  // open sends nothing to nobody: back to the page, which now asks for one.
  if (!email.trim()) return redirect("/forgot-password", 303);
  const allowed = await consume(`forgot:${ip}`, 5, 15 * 60);
  if (own && (!allowed || (await linkRequestsSpent(locals.member!.id)))) return redirect("/forgot-password?error=limit", 303);
  if (allowed) await enqueueAddressRequest({ kind: "password-reset", email, baseUrl: trustedOrigin(url) });
  return redirect("/forgot-password?sent=1", 303);
};
