import { createHash, timingSafeEqual } from "node:crypto";

import { signPayload } from "./unsubscribe.js";

// A browser that has signed in to an account before carries a signed cookie
// naming that account (OWASP "device cookies"). Presenting a good one for the
// account it is signing in to skips the ACCOUNT-WIDE sign-in lanes only
// (services/sign-in-guard.ts), so a stranger's guesses at an address cannot
// keep its owner out of their own browser. It never skips the per-address,
// per-network or per-address-and-account limits, and its own failures are
// capped (`deviceKey`).
//
// 🛑 It is not a session and grants nothing: no cookie, or a forged or expired
// one, simply means the account's lanes apply as they do for anybody.

export const DEVICE_COOKIE = "harbour_device";
const TTL_SECONDS = 90 * 24 * 3600;

const account = (email: string): string => email.trim().toLowerCase();
const sign = (email: string, expires: number): string => signPayload(`device:${account(email)}:${expires}`);

export function deviceCookieValue(email: string, now: number = Date.now()): string {
  const expires = Math.floor(now / 1000) + TTL_SECONDS;
  return `${expires}.${sign(email, expires)}`;
}

export function deviceCookieValid(value: string | null | undefined, email: string, now: number = Date.now()): boolean {
  if (!value) return false;
  const [expiresText, signature, ...rest] = value.split(".");
  const expires = Number(expiresText);
  if (rest.length > 0 || !signature || !Number.isInteger(expires) || expires * 1000 < now) return false;
  const want = Buffer.from(sign(email, expires));
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The counter of one device's failures; the cookie itself never goes in a key. */
export const deviceKey = (value: string): string => `login-device:${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;

type CookieJar = { set: (name: string, value: string, options: Record<string, unknown>) => void };

export function setDeviceCookie(cookies: CookieJar, email: string, secure: boolean): void {
  cookies.set(DEVICE_COOKIE, deviceCookieValue(email), { httpOnly: true, sameSite: "lax", path: "/", maxAge: TTL_SECONDS, secure });
}
