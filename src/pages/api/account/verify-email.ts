import type { APIRoute } from "astro";

import { createSession, SESSION_COOKIE } from "../../../services/auth.js";
import { setDeviceCookie } from "../../../services/device-cookie.js";
import { verifyEmailToken } from "../../../services/free-year.js";
import { clientIp, consume, isLimited } from "../../../services/rate-limit.js";

// Confirm an email address from an emailed link: a free-first-year
// application's, or the one sent when staff change somebody's address.
//
// 🛑 THE OFFICE'S LINK ONLY CONFIRMS: no session, no password (`signIn`).
//
// 🛑 THE APPLICATION'S SIGNS THEM IN: whoever opens the link has proved they hold the address,
// and a signed-out join takes no password (services/membership.ts,
// `createJoiner`), so there is none to ask for. The welcome email sent on
// approval sets it (`accountPathFor`).
//
// 🛑 IT DOES NOT MAKE THEM A MEMBER. The membership stays `pending` until the
// membership secretary approves it, so the account this session opens shows an
// application waiting rather than a membership.
//
// Form POST, so Astro's checkOrigin guards it against CSRF like every other.
export const prerender = false;

export const POST: APIRoute = async ({ request, clientAddress, cookies, url, redirect }) => {
  const form = await request.formData();
  const token = String(form.get("token") ?? "");
  const back = `/verify-email/${encodeURIComponent(token)}`;

  // Keyed on the address pressing the button, at the same rate the reset form
  // takes: a token is 32 random bytes, so this is about the cost of guessing
  // rather than about the chance of it.
  const limitKey = `verify:${clientIp(request, clientAddress)}`;
  if (await isLimited(limitKey, 20, 15 * 60)) return redirect(`${back}?error=throttled`, 303);

  const outcome = await verifyEmailToken(token);
  if (!outcome.ok) {
    // Only a bad token is evidence of guessing; the page re-reads the token and
    // answers `used` or `expired` with something the applicant can act on.
    if (outcome.reason === "invalid") await consume(limitKey, 20, 15 * 60);
    return redirect(back, 303);
  }

  if (!outcome.signIn) return redirect(back, 303);

  const session = await createSession(outcome.memberId);
  cookies.set(SESSION_COOKIE, session.token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    expires: session.expiresAt,
    secure: url.protocol === "https:",
  });
  await setDeviceCookie(cookies, { memberId: outcome.memberId }, url.protocol === "https:");
  return redirect("/account?verified=1", 303);
};
