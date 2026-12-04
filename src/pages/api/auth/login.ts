import type { APIRoute } from "astro";

import { safeNextPath } from "../../../lib/safe-redirect.js";
import { recordAudit } from "../../../services/audit.js";
import { actorFor, createSession, findLoginMember, SESSION_COOKIE, staffAccountFor } from "../../../services/auth.js";
import { isStaff } from "../../../services/authz.js";
import { clearLimit, clientIp, consume, isLimited, loginAccountKey } from "../../../services/rate-limit.js";
import { CHALLENGE_COOKIE, createLoginChallenge, isTwoFactorEnabled } from "../../../services/two-factor.js";

// Email/password login. Form POST (works without JS): verify → create session →
// set the httpOnly cookie → redirect (to ?next, else their account on the
// public site, staff included: Harbour is one click away in the avatar menu).
//
// Rate-limited against credential stuffing (a go-live gate). Only FAILED
// attempts count — successful sign-ins are free, so legitimate bursts (a busy
// NAT, the e2e suite) never lock anyone out. Two keys: per IP+email
// (5 / 15 min; success clears it) and a coarse per-IP cap across all emails
// (50 / 15 min) to catch email-rotating attacks.
//
// A third, per ACCOUNT, catches the other rotation: many IPs at one address.
// It never locks the member out. Past ACCOUNT_LIMIT failures in an hour the
// address goes into a slow lane, one attempt every ACCOUNT_SLOW_SECONDS from
// anywhere, so guessing drops to a few hundred an hour while the member still
// gets in on a retry. A sign-in or a completed password reset clears it. It is
// keyed by the typed address, so a known and an unknown one are treated alike.
export const prerender = false;

const WINDOW = 15 * 60;
const PAIR_LIMIT = 5;
const IP_LIMIT = 50;
const ACCOUNT_WINDOW = 60 * 60;
const ACCOUNT_LIMIT = 50;
const ACCOUNT_SLOW_SECONDS = 10;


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
  const pairKey = `login:${ip}:${email.trim().toLowerCase()}`;
  const ipKey = `login-ip:${ip}`;
  const accountKey = loginAccountKey(email);
  if ((await isLimited(ipKey, IP_LIMIT, WINDOW)) || (await isLimited(pairKey, PAIR_LIMIT, WINDOW))) {
    return redirect(`/sign-in?error=rate${q}`, 303);
  }
  if ((await isLimited(accountKey, ACCOUNT_LIMIT, ACCOUNT_WINDOW)) && !(await consume(`${accountKey}:slow`, 1, ACCOUNT_SLOW_SECONDS))) {
    return redirect(`/sign-in?error=rate${q}`, 303);
  }

  const member = await findLoginMember(email, password);
  if (!member) {
    await consume(pairKey, PAIR_LIMIT, WINDOW);
    await consume(ipKey, IP_LIMIT, WINDOW);
    await consume(accountKey, ACCOUNT_LIMIT, ACCOUNT_WINDOW);
    // A failed attempt is only audited when the address tried belongs to a STAFF
    // account. Two reasons, and both matter: a failure against a staff login is
    // the shape of an attack on the whole membership, while a member mistyping
    // their own password is noise; and auditing every failure would write
    // attacker-chosen text into the Society's audit trail, once per request.
    await auditStaffSignIn(email, false);
    return redirect(`/sign-in?error=1${q}`, 303);
  }
  await clearLimit(pairKey);
  await clearLimit(accountKey);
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

  // Everyone lands on the public site, staff included , reversing
  // #816's landing in each role's admin section): their account, or the page
  // they were going to. Harbour is in the avatar menu.
  return redirect(next ?? "/account", 303);
};
