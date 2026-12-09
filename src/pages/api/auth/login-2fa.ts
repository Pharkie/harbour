import { createHash } from "node:crypto";

import type { APIRoute } from "astro";

import { safeNextPath } from "../../../lib/safe-redirect.js";
import { recordAudit } from "../../../services/audit.js";
import { actorFor, createSession, SESSION_COOKIE, staffAccountById, validateSessionToken } from "../../../services/auth.js";
import { isStaff } from "../../../services/authz.js";
import { setDeviceCookie } from "../../../services/device-cookie.js";
import { clearLimit, clientIp, consume, hit, isLimited, refund, windowLeft } from "../../../services/rate-limit.js";
import { accountLabel, CHALLENGE_COOKIE, clearLoginChallenge, peekLoginChallenge, useCode } from "../../../services/two-factor.js";

// The second sign-in step: the password already passed (the challenge cookie set
// by /api/auth/login proves it). Verify the TOTP / backup code, then issue the
// real session. Brute-forcing the 6-digit code is rate-limited per IP AND per
// account: whoever reaches this step already holds the password, and a fresh
// challenge costs them only another password POST, so a per-IP limit alone is
// spread across as many addresses as they have.
export const prerender = false;

const WINDOW = 15 * 60;
const CODE_LIMIT = 10; // generous for a real user, infeasible for brute force (1e6 space)
// Wrong codes one challenge takes before it is burnt and the password is asked
// for again. Without it a challenge allowed as many guesses as the account limit
// (ten), and a fresh one costs an attacker only a correct password.
const CHALLENGE_WRONG_LIMIT = 5;
// Wrong codes one account takes in a day, from anywhere and across challenges.
// Past it the step refuses for the rest of the day, however many passwords were
// entered, and the superadmins are told once.
const DAY_LIMIT = 30;
const DAY = 24 * 3600;


export const POST: APIRoute = async ({ request, cookies, url, redirect, clientAddress }) => {
  const form = await request.formData();
  const code = String(form.get("code") ?? "");
  const next = safeNextPath(form.get("next"));
  const verifyBack = (err: string): string => {
    const qs = new URLSearchParams();
    if (next) qs.set("next", next);
    qs.set("error", err);
    return `/sign-in/verify?${qs.toString()}`;
  };

  const challenge = cookies.get(CHALLENGE_COOKIE)?.value ?? null;
  if (!challenge) return redirect("/sign-in?error=1", 303); // no challenge → restart at the password

  const ip = clientIp(request, clientAddress);
  const ipKey = `2fa:${ip}`;
  const memberId = await peekLoginChallenge(challenge);
  if (!memberId) {
    cookies.delete(CHALLENGE_COOKIE, { path: "/" });
    return redirect("/sign-in", 303); // expired/invalid — sign in again
  }
  const accountKey = `2fa-member:${memberId}`;
  const dayKey = `2fa-day:${memberId}`;
  if (await isLimited(dayKey, DAY_LIMIT, DAY)) return redirect(`${verifyBack("rate")}&wait=${Math.max(await windowLeft(dayKey, DAY), 1)}`, 303);
  // 🛑 COUNTED BEFORE IT IS JUDGED, so a burst of parallel attempts cannot all
  // slip under the limit; given back below when it was not a wrong code. A
  // refused attempt gives back the count still under its limit, so a locked-out
  // member retrying does not fill the address shared with colleagues, nor a
  // busy address a member's own count.
  const ipOk = await consume(ipKey, CODE_LIMIT, WINDOW);
  const accountOk = await consume(accountKey, CODE_LIMIT, WINDOW);
  if (!ipOk || !accountOk) {
    if (ipOk) await refund(ipKey);
    if (accountOk) await refund(accountKey);
    const wait = Math.max(ipOk ? 0 : await windowLeft(ipKey, WINDOW), accountOk ? 0 : await windowLeft(accountKey, WINDOW), 1);
    return redirect(`${verifyBack("rate")}&wait=${wait}`, 303);
  }

  const use = await useCode(memberId, code);
  if (use === "reused") {
    // Taken once already (services/two-factor.ts `useCode`): not a wrong code.
    await refund(ipKey);
    await refund(accountKey);
    return redirect(verifyBack("used"), 303);
  }
  if (use === "wrong") {
    // A wrong code at the STRONGEST gate is the attempt most worth a trail:
    // an attacker here already holds the password.
    const who = await staffAccountById(memberId);
    if (who) await recordAudit({ actor: who, action: "auth.staff_2fa_failed", subjectId: who.id });
    // Counted BEFORE the burn below returns, so the fifth wrong code of a
    // challenge counts toward the day's cap like the other four.
    if ((await hit(dayKey, DAY)) === DAY_LIMIT) {
      const { sendStaffNotice } = await import("../../../services/staff-change-notice.js");
      await sendStaffNotice({ headline: "Repeated wrong sign-in codes", what: `${DAY_LIMIT} wrong two-factor codes have been entered for ${await accountLabel(memberId)} today, so its code step is refused until the day's window ends or the member resets their password.`, at: new Date() });
    }
    // The fifth wrong code burns this challenge: the password has to be entered
    // again before any more guesses.
    const challengeKey = `2fa-challenge:${createHash("sha256").update(challenge).digest("hex")}`;
    if (!(await consume(challengeKey, CHALLENGE_WRONG_LIMIT - 1, 10 * 60))) {
      await clearLoginChallenge(challenge);
      cookies.delete(CHALLENGE_COOKIE, { path: "/" });
      return redirect(`/sign-in?error=codes${next ? `&next=${encodeURIComponent(next)}` : ""}`, 303);
    }
    return redirect(verifyBack("1"), 303);
  }

  // Verified: consume the challenge, issue the real session.
  await clearLimit(accountKey);
  await clearLimit(dayKey);
  await clearLimit(`2fa-challenge:${createHash("sha256").update(challenge).digest("hex")}`);
  await refund(ipKey);
  await clearLoginChallenge(challenge);
  cookies.delete(CHALLENGE_COOKIE, { path: "/" });
  const { token, expiresAt } = await createSession(memberId);
  cookies.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/", expires: expiresAt, secure: url.protocol === "https:" });

  const me = await validateSessionToken(token);
  await setDeviceCookie(cookies, { memberId }, url.protocol === "https:");
  // The password step recorded auth.staff_2fa_pending; THIS is where a 2FA
  // staff sign-in actually completes, so this is where "signed in" is true.
  if (me && isStaff(me)) {
    await recordAudit({
      actor: actorFor(me),
      action: "auth.staff_signed_in",
      subjectId: me.id,
      detail: { ip },
    });
  }
  // The public site, as at the password step (api/auth/login.ts).
  return redirect(next ?? "/account", 303);
};
