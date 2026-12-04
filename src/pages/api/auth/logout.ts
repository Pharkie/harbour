import type { APIRoute } from "astro";

import { RENEWAL_BANNER_HIDDEN_COOKIE } from "../../../lib/renewal-notice.js";
import { REQUIRED_ACTION_NEXT_COOKIE } from "../../../lib/required-actions.js";
import { safeNextPath } from "../../../lib/safe-redirect.js";
import { invalidateSessionToken, SESSION_COOKIE } from "../../../services/auth.js";

// Sign out: revoke the session server-side and clear the cookie. Form POST.
//
// `next` sends them back where they were: the booking panel's "Not you?" signs
// out to book as somebody else and must land back on the event. Sanitised
// through safeNextPath, the same guard the sign-in routes use: an open redirect
// off a sign-out link is still an open redirect.
export const prerender = false;

export const POST: APIRoute = async ({ cookies, redirect, request }) => {
  const token = cookies.get(SESSION_COOKIE)?.value;
  if (token) await invalidateSessionToken(token);
  cookies.delete(SESSION_COOKIE, { path: "/" });
  // The funnel's return target belongs to the session that was interrupted. On a
  // shared computer, leaving it behind would send the NEXT person who finishes a
  // wizard to the last one's page.
  cookies.delete(REQUIRED_ACTION_NEXT_COOKIE, { path: "/" });
  // A closed renewal banner is closed for the visit, and is back at the next
  // sign-in (lib/renewal-notice.ts).
  cookies.delete(RENEWAL_BANNER_HIDDEN_COOKIE, { path: "/" });
  const form = await request.formData().catch(() => null);
  return redirect(safeNextPath(form?.get("next")) ?? "/", 303);
};
