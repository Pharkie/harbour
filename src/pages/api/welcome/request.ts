import type { APIRoute } from "astro";

import { baseUrl } from "../../../lib/env.js";
import { enqueueAddressRequest } from "../../../services/jobs.js";
import { clientIp, consume } from "../../../services/rate-limit.js";
import { turnstileCheck } from "../../../services/sign-in-guard.js";

/**
 * "Email me a link", from a member who typed the address of the site themselves
 * rather than trusting a link in their inbox.
 *
 * 🛑 It always answers the same way. A member address, a non-member address and
 * a typo all end at the same confirmation, so the form cannot be used to find
 * out who belongs to the Society. Over the rate limit it answers identically
 * too, and simply does not send: a visible "too many attempts" would confirm
 * that the earlier addresses were worth retrying.
 *
 * The same shape as `/api/auth/forgot-password`.
 */
export const prerender = false;

export const POST: APIRoute = async ({ request, redirect, clientAddress }) => {
  const form = await request.formData();
  const email = String(form.get("email") ?? "");

  // With Turnstile set up (services/sign-in-guard.ts) a request for a link passes the
  // same Turnstile check as a sign-in.
  const ip = clientIp(request, clientAddress);
  if ((await turnstileCheck(form, ip, "welcome-request")) === "fail") return redirect("/welcome?error=check", 303);

  // consume() returns TRUE for allowed.
  const allowed = await consume(`welcome-request:${ip}`, 5, 15 * 60);
  // The lookup and the send run on the job queue, so the answer takes as long
  // for a member's address as for anybody else's.
  if (allowed) await enqueueAddressRequest({ kind: "welcome-link", email, baseUrl: baseUrl() });

  return redirect("/welcome?sent=1", 303);
};
