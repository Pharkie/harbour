import type { APIRoute } from "astro";

import { safeNextPath } from "../../../lib/safe-redirect.js";
import { recordAudit } from "../../../services/audit.js";
import { actorFor, createSession, findLoginMember, SESSION_COOKIE, staffAccountFor } from "../../../services/auth.js";
import { isStaff } from "../../../services/authz.js";
import { clientIp } from "../../../services/rate-limit.js";
import { DEVICE_COOKIE, setDeviceCookie } from "../../../services/device-cookie.js";
import { beginAttempt, blockedFor, turnstileCheck } from "../../../services/sign-in-guard.js";
import { CHALLENGE_COOKIE, createLoginChallenge, isTwoFactorEnabled } from "../../../services/two-factor.js";

// Email/password login. Form POST (works without JS): verify → create session →
// set the httpOnly cookie → redirect (to ?next, else their account on the
// public site, staff included: Harbour is one click away in the avatar menu).
//
// Rate-limited against credential stuffing and spraying: the limits and the
// Turnstile are in services/sign-in-guard.ts. Every try is counted before the
// password is judged and a correct one gives its counts back, so legitimate bursts (a busy NAT, the e2e suite) never lock anyone out,
// and nobody is ever locked out for good: every limit is a wait, and a sign-in
// or a completed password reset clears the account's counts. The account is
// keyed by the typed address, so a known and an unknown one are treated alike.
export const prerender = false;

/** Audit a sign-in attempt against a STAFF address. Silent for anyone else, and
 *  for an address that matches no account at all — see the note at the call. */
async function auditStaffSignIn(email: string, ok: boolean): Promise<void> {
  const who = await staffAccountFor(email);
  if (!who) return;
  await recordAudit({
    actor: who,
    action: ok ? "auth.staff_signed_in" : "auth.staff_sign_in_failed",
    subjectId: who.id,
  });
}

export const POST: APIRoute = async ({ request, cookies, url, redirect, clientAddress }) => {
  const form = await request.formData();
  const email = String(form.get("email") ?? "");
  const password = String(form.get("password") ?? "");
  const next = safeNextPath(form.get("next"));
  const q = next ? `&next=${encodeURIComponent(next)}` : "";

  const ip = clientIp(request, clientAddress);
  // With Turnstile set up, every sign-in asks for its check, BEFORE anything is
  // counted: a bot without a token must not be able to use up an account's lane
  // and so lock its owner out. A missing or refused token counts nothing;
  // Cloudflare being unreachable falls back to the account's one-a-minute lane
  // instead of locking everyone out.
  // A blocked address is refused first: it costs no call to Cloudflare.
  const blocked = await blockedFor(ip);
  if (blocked > 0) return redirect(`/sign-in?error=rate&wait=${blocked}${q}`, 303);
  const check = await turnstileCheck(form, ip, "sign-in", email);
  if (check === "fail") return redirect(`/sign-in?error=check${q}`, 303);
  const attempt = await beginAttempt(ip, email, { device: cookies.get(DEVICE_COOKIE)?.value, degraded: check === "unreachable" });
  if (attempt.wait > 0) return redirect(`/sign-in?error=rate&wait=${attempt.wait}${q}`, 303);

  const member = await findLoginMember(email, password);
  if (!member) {
    await attempt.settle(false);
    // A failed attempt is only audited when the address tried belongs to a STAFF
    // account. Two reasons, and both matter: a failure against a staff login is
    // the shape of an attack on the whole membership, while a member mistyping
    // their own password is noise; and auditing every failure would write
    // attacker-chosen text into the Society's audit trail, once per request.
    await auditStaffSignIn(email, false);
    return redirect(`/sign-in?error=1${q}`, 303);
  }
  await attempt.settle(true);
  // Recorded BEFORE the session cookie is set, on the same rule as the export:
  // the act and its record are one thing. With 2FA on, the password step gets
  // its OWN action, so a failed second factor never reads as a completed
  // sign-in; the 2FA step records the sign-in.
  const twoFactor = await isTwoFactorEnabled(member.id);
  if (isStaff(member)) {
    await recordAudit({
      actor: actorFor(member),
      action: twoFactor ? "auth.staff_2fa_pending" : "auth.staff_signed_in",
      subjectId: member.id,
      detail: { ip },
    });
  }

  // Two-factor: if the member has it on, don't issue the session yet — hand off to
  // the code step with a single-use, short-lived challenge cookie (the password is
  // proven, but not the second factor).
  if (twoFactor) {
    const challenge = await createLoginChallenge(member.id);
    cookies.set(CHALLENGE_COOKIE, challenge, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 600, secure: url.protocol === "https:" });
    return redirect(`/sign-in/verify${next ? `?next=${encodeURIComponent(next)}` : ""}`, 303);
  }

  const { token, expiresAt } = await createSession(member.id);
  cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
    secure: url.protocol === "https:",
  });
  await setDeviceCookie(cookies, { email: member.email }, url.protocol === "https:");

  // Everyone lands on the public site, staff included , reversing
  // #816's landing in each role's admin section): their account, or the page
  // they were going to. Harbour is in the avatar menu.
  return redirect(next ?? "/account", 303);
};
