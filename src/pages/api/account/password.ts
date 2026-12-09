import type { APIRoute } from "astro";

import { changeOwnPassword, MIN_PASSWORD_LENGTH, type PasswordChangeResult } from "../../../services/account.js";
import { DEVICE_COOKIE, setDeviceCookie } from "../../../services/device-cookie.js";
import { accountAttempt } from "../../../services/sign-in-guard.js";
import { invalidateOtherSessions, SESSION_COOKIE } from "../../../services/auth.js";

// Member self-service password change. Form POST (works without JS): verify the
// current password → replace the hash → redirect back with a status. Gated on a
// signed-in actor; Astro's checkOrigin guards the form POST against CSRF.
export const prerender = false;

// Result code → the ?error slug the page renders. "ok" redirects to ?changed=1.
const ERROR_SLUG: Record<Exclude<PasswordChangeResult, "ok">, string> = {
  unauthenticated: "auth",
  weak: "weak",
  breached: "breached",
  no_credential: "nocred",
  wrong_current: "current",
};

export const POST: APIRoute = async ({ cookies, request, locals, redirect, url }) => {
  if (!locals.actor?.id) return redirect("/sign-in?next=/account/password", 303);
  const form = await request.formData();
  const current = String(form.get("current") ?? "");
  const next = String(form.get("next") ?? "");
  const confirm = String(form.get("confirm") ?? "");
  // The embedded form on /account/details sends returnTo; it reads pwok/pwerror
  // (the standalone /account/password page keeps changed/error). Whitelist the
  // path so it can't be turned into an open redirect.
  const toDetails = form.get("returnTo") === "/account/details";
  const ok = toDetails ? "/account/details?pwok=1" : "/account/password?changed=1";
  const err = (slug: string) => (toDetails ? `/account/details?pwerror=${slug}` : `/account/password?error=${slug}`);

  if (next !== confirm) return redirect(err("match"), 303);
  if (next.length < MIN_PASSWORD_LENGTH) return redirect(err("weak"), 303);

  // A guess at the current password counts under the account's sign-in lanes
  // (services/sign-in-guard.ts), so a stolen session cannot be used to guess
  // it faster than the sign-in form allows.
  const email = locals.member?.email;
  const attempt = email ? await accountAttempt(email, cookies.get(DEVICE_COOKIE)?.value) : null;
  if (attempt && attempt.wait > 0) return redirect(`${err("rate")}&wait=${attempt.wait}`, 303);
  const result = await changeOwnPassword(locals.actor, current, next);
  // Only a wrong current password is a guess; a weak or breached new one never
  // tested it, so it gives the try back.
  await attempt?.settle(result === "ok" ? "ok" : result === "wrong_current" ? "wrong" : "other");
  if (result !== "ok") return redirect(err(ERROR_SLUG[result]), 303);

  // 🛑 A password change ends every other session, as a reset does: somebody who
  // changes it because another person is in their account must not leave that
  // person signed in. Their own session is kept, as signing them out of the tab
  // they are using gains nothing. The count travels back so the page can say
  // what happened.
  // The password changed, so earlier device cookies are dead: this browser gets a fresh one.
  await setDeviceCookie(cookies, { memberId: locals.actor.id! }, url.protocol === "https:");
  const ended = await invalidateOtherSessions(locals.actor.id!, cookies.get(SESSION_COOKIE)?.value ?? null);
  const suffix = ended > 0 ? `&signedout=${ended}` : "";
  return redirect(`${ok}${suffix}`, 303);
};
