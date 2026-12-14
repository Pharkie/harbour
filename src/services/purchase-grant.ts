import { createHmac, timingSafeEqual } from "node:crypto";

import type { AstroCookieSetOptions } from "astro";

import { env } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";

// What a signed-out buyer reads with, in the browser they paid in.
//
// 🛑 A PURCHASE IS NOT AN ACCOUNT. Stripe's page takes whatever address the
// buyer types, so paying proves nothing about who owns it. The success page
// therefore signs nobody in: it gives this browser a signed cookie naming the
// purchases it paid for, and the journal's read checks (`hasReadAccess`) let it
// read exactly those, the article or the issue bought. It opens no account,
// shows no account page, and carries no name or address. The account itself is
// reached only through the set-password link in the purchase email, which is
// what proves the address.
//
// The cookie names contribution ids only; whether one still reads anything is
// asked of the database at read time, so a refund ends it.

export const PURCHASE_GRANT_COOKIE = "harbour_purchases";

/** The part of Astro's cookies this reads and writes. */
type CookieJar = { get(name: string): { value: string } | undefined; set(name: string, value: string, options?: AstroCookieSetOptions): void };
const TTL_SECONDS = 30 * 24 * 3600;
/** The most purchases one browser's cookie carries; the oldest drop off. */
const MAX_GRANTS = 20;

/** The signing key, derived with a label of its own. Null on a box that sends
 *  email but has no secret: no grant is set or honoured rather than one signed
 *  with a public constant, and the buyer uses the email's link instead. */
function signingKey(): Buffer | null {
  const secret = env("UNSUBSCRIBE_SECRET") || env("TWO_FACTOR_KEY") || (env("EMAIL_SENDING_ENABLED") === "true" ? null : "harbour-dev-purchase-grant");
  return secret ? createHmac("sha256", secret).update("harbour-purchase-grant:v1").digest() : null;
}

const sign = (key: Buffer, body: string): string => createHmac("sha256", key).update(body).digest("base64url");

/** The contribution ids a cookie value grants, or none when it is absent,
 *  forged, malformed or expired. */
export function readPurchaseGrant(value: string | null | undefined, now: number = Date.now()): string[] {
  const key = signingKey();
  if (!key || !value) return [];
  const [expiresText, idsText, signature, ...rest] = value.split(".");
  const expires = Number(expiresText);
  if (rest.length > 0 || !idsText || !signature || !Number.isInteger(expires) || expires * 1000 < now) return [];
  const want = Buffer.from(sign(key, `${expires}.${idsText}`));
  const got = Buffer.from(signature);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return [];
  return idsText.split("_").filter((id) => UUID_RE.test(id));
}

/** The cookie value granting `ids`; null when no key is available. */
export function purchaseGrantValue(ids: readonly string[], now: number = Date.now()): string | null {
  const key = signingKey();
  if (!key) return null;
  const kept = [...new Set(ids.filter((id) => UUID_RE.test(id)))].slice(-MAX_GRANTS);
  if (kept.length === 0) return null;
  const expires = Math.floor(now / 1000) + TTL_SECONDS;
  const body = `${expires}.${kept.join("_")}`;
  return `${body}.${sign(key, body)}`;
}

/** The purchases this request's browser holds. */
export function purchaseGrantsFrom(cookies: Pick<CookieJar, "get">): string[] {
  return readPurchaseGrant(cookies.get(PURCHASE_GRANT_COOKIE)?.value);
}

/** Add one purchase to this browser's grant. Returns whether it was set. */
export function addPurchaseGrant(cookies: CookieJar, contributionId: string, secure: boolean): boolean {
  const held = purchaseGrantsFrom(cookies).filter((id) => id !== contributionId);
  const value = purchaseGrantValue([...held, contributionId]);
  if (!value) return false;
  cookies.set(PURCHASE_GRANT_COOKIE, value, { httpOnly: true, sameSite: "lax", path: "/", maxAge: TTL_SECONDS, secure });
  return true;
}
