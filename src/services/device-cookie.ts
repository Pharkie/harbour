import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { authCredentials, members } from "../db/schema/index.js";
import { env } from "../lib/env.js";

// A browser that has signed in to an account before carries a signed cookie
// naming that account (OWASP "device cookies"). Presenting a good one for the
// account it is signing in to skips the ACCOUNT-WIDE sign-in lanes only
// (services/sign-in-guard.ts), so a stranger's guesses at an address cannot
// keep its owner out of their own browser. It never skips the per-address,
// per-network or per-address-and-account limits, and its own failures are
// capped per cookie and per account (`deviceKey`, `LIMITS.deviceAccount`).
//
// 🛑 It is not a session and grants nothing: no cookie, or a forged, expired or
// stale one, simply means the account's lanes apply as they do for anybody.
//
// 🛑 TWO THINGS KEEP IT UNFORGEABLE. The signing key is derived (with a label of
// its own) from a server secret that must be really set: with none, no cookie
// is set and none is honoured, rather than signing with a public constant. And
// the signature covers a stamp of the account's CURRENT password, so a password
// change or reset ends every cookie issued before it.

export const DEVICE_COOKIE = "harbour_device";
const TTL_SECONDS = 90 * 24 * 3600;

/** The key the cookie is signed with, or null when the box has no real secret. */
function signingKey(): Buffer | null {
  const secret = env("UNSUBSCRIBE_SECRET") || env("TWO_FACTOR_KEY");
  return secret ? createHmac("sha256", secret).update("harbour-device-cookie:v1").digest() : null;
}

const account = (email: string): string => email.trim().toLowerCase();

/** A short stamp of the password in force: changes when the password does. */
export const stampOf = (hashedPassword: string): string => createHash("sha256").update(hashedPassword).digest("hex").slice(0, 16);

const sign = (key: Buffer, email: string, stamp: string, expires: number): string =>
  createHmac("sha256", key).update(`${account(email)}:${stamp}:${expires}`).digest("base64url");

/** The cookie for this account and password stamp; null when no secret is set. */
export function deviceCookieValue(email: string, stamp: string, now: number = Date.now()): string | null {
  const key = signingKey();
  if (!key) return null;
  const expires = Math.floor(now / 1000) + TTL_SECONDS;
  return `${expires}.${sign(key, email, stamp, expires)}`;
}

export function deviceCookieValid(value: string | null | undefined, email: string, stamp: string, now: number = Date.now()): boolean {
  const key = signingKey();
  if (!key || !value) return false;
  const [expiresText, signature, ...rest] = value.split(".");
  const expires = Number(expiresText);
  if (rest.length > 0 || !signature || !Number.isInteger(expires) || expires * 1000 < now) return false;
  const want = Buffer.from(sign(key, email, stamp, expires));
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The counter of one device's failures; the cookie itself never goes in a key. */
export const deviceKey = (value: string): string => `login-device:${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;
/** The counter of ALL devices' failures at one account. */
export const deviceAccountKey = (email: string): string => `login-device-acct:${account(email)}`;

/** The password stamp of the account at this address (or member id); null when
 *  it has no password. */
async function whoseStamp(who: { email: string } | { memberId: string }): Promise<{ email: string; stamp: string } | null> {
  const [row] = await db
    .select({ email: members.email, hashed: authCredentials.hashedPassword })
    .from(authCredentials)
    .innerJoin(members, eq(members.id, authCredentials.memberId))
    .where(and(eq(authCredentials.type, "password"), "email" in who ? eq(members.email, account(who.email)) : eq(members.id, who.memberId)))
    .limit(1);
  return row?.hashed ? { email: row.email, stamp: stampOf(row.hashed) } : null;
}

/** Is this cookie good for this account, as its password stands now? */
export async function deviceCookieGood(value: string | null | undefined, email: string): Promise<boolean> {
  if (!value || !signingKey()) return false;
  const who = await whoseStamp({ email });
  return who ? deviceCookieValid(value, email, who.stamp) : false;
}

type CookieJar = { set: (name: string, value: string, options: Record<string, unknown>) => void };

/** Mark this browser as the account's, after a full sign-in, a completed reset
 *  or a verified address. Does nothing when the box has no signing secret. */
export async function setDeviceCookie(cookies: CookieJar, who: { email: string } | { memberId: string }, secure: boolean): Promise<void> {
  const found = await whoseStamp(who);
  const value = found ? deviceCookieValue(found.email, found.stamp) : null;
  if (value) cookies.set(DEVICE_COOKIE, value, { httpOnly: true, sameSite: "lax", path: "/", maxAge: TTL_SECONDS, secure });
}
