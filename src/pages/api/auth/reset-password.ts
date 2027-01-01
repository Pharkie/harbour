import type { APIRoute } from "astro";

import { MIN_PASSWORD_LENGTH } from "../../../services/account.js";
import { createSession, SESSION_COOKIE, staffAccountById } from "../../../services/auth.js";
import { resetPassword } from "../../../services/password-reset.js";
import { clientIp, consume, isLimited } from "../../../services/rate-limit.js";
import { WELCOME_TWO_FACTOR_PATH } from "../../../lib/onboarding-steps.js";
import { recordAudit } from "../../../services/audit.js";
import { setDeviceCookie } from "../../../services/device-cookie.js";
import { isTwoFactorEnabled } from "../../../services/two-factor.js";

// Consume a reset token + set a new password. Form POST. On success the member's
// sessions are revoked (in the service).
//
// Where they land depends on what the token was FOR. An ordinary reset sends
// them to sign in afresh. A `welcome` token — the cut-over link — signs them in
// and opens two-factor set-up, the step before the numbered ones: they have
// just proved they hold the link and chosen the password themselves, so a
// sign-in form asking for it again tests nothing and loses people at the last
// step. While staff two-factor is required, the welcome steps send an
// unenrolled staff member back there, and Harbour stays shut to them either
// way; everyone else may skip it.
//
// 🛑 EXCEPT an account with two-factor ALREADY on. Holding the link proves the
// mailbox, which is what a second factor is there to survive, so it signs in
// afresh like a reset: password, then their code. An account WITHOUT a second
// factor has nothing for the link to get round: the password they just chose
// signs them in at the form anyway. A staff sign-in here is audited as one at
// the form is.
export const prerender = false;

export const POST: APIRoute = async ({ request, redirect, cookies, url }) => {
  const form = await request.formData();
  const token = String(form.get("token") ?? "");
  const next = String(form.get("next") ?? "");
  const confirm = String(form.get("confirm") ?? "");
  const from = String(form.get("from") ?? "");
  const back = from === "welcome" ? `/welcome/${encodeURIComponent(token)}` : `/reset-password/${encodeURIComponent(token)}`;

  // 🛑 Rate-limited because a token can be guessed at, and a welcome token lives
  // ninety days rather than an hour.
  //
  // 🛑 It counts FAILURES only, and that is the load-bearing part, not the
  // number. At cut-over several hundred members open their link within a few
  // days, some behind one address (a university counselling service, an NHS
  // trust, a group practice). Counting every attempt would lock out the tenth
  // colleague on the busiest day. A member with a real link never touches this
  // counter; somebody guessing burns it on their first few tries.
  const limitKey = `reset-consume:${clientIp(request)}`;
  if (await isLimited(limitKey, 20, 15 * 60)) return redirect(`${back}?error=throttled`, 303);

  if (next !== confirm) return redirect(`${back}?error=match`, 303);
  if (next.length < MIN_PASSWORD_LENGTH) return redirect(`${back}?error=weak`, 303);

  const { result, memberId, purpose } = await resetPassword(token, next);
  if (result !== "ok") {
    // Only a bad token is evidence of guessing. A password that is too short is
    // a member mistyping and must not count against their whole building.
    if (result === "invalid") await consume(limitKey, 20, 15 * 60);
    return redirect(`${back}?error=${result}`, 303);
  }

  // The member has just proved the mailbox: this browser is theirs, so a pause
  // from a stranger's guesses at the account does not hold it out.
  if (memberId) await setDeviceCookie(cookies, { memberId }, url.protocol === "https:");

  if (purpose === "welcome" && memberId && !(await isTwoFactorEnabled(memberId))) {
    const staff = await staffAccountById(memberId);
    if (staff) await recordAudit({ actor: staff, action: "auth.staff_signed_in", subjectId: memberId, detail: { ip: clientIp(request) } });
    const session = await createSession(memberId);
    cookies.set(SESSION_COOKIE, session.token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      expires: session.expiresAt,
      secure: url.protocol === "https:",
    });
    return redirect(WELCOME_TWO_FACTOR_PATH, 303);
  }
  // `reset=set`: a welcome or set-password link sets a FIRST password, so the
  // sign-in page must not tell them it was reset.
  if (purpose === "welcome") return redirect(`/sign-in?reset=set&next=${encodeURIComponent("/welcome/step/welcome")}`, 303);
  return redirect(purpose === "set-password" || purpose === "restore" ? "/sign-in?reset=set" : "/sign-in?reset=1", 303);
};
