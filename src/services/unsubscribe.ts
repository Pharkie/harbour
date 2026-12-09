import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { baseUrl, env } from "../lib/env.js";
import { emailCategoryLabel, isMemberSelectable } from "../lib/email-prefs.js";

// One-click unsubscribe link tokens — an HMAC of the member id, so links are
// unforgeable without storing a per-member token. Pure; the DB opt-out lives in
// the campaigns service.

// Signing secret for the HMAC. Once email is actually going out
// (EMAIL_SENDING_ENABLED), an unset secret is a real hole — anyone who knows a
// member id could forge an opt-out link — so fail closed. While sending is off
// (dev, and the production build, which runs with the flag unset) keep a stable
// fallback so local links work. Resolved lazily so module load never throws.
function unsubscribeSecret(): string {
  const secret = env("UNSUBSCRIBE_SECRET");
  if (secret) return secret;
  if (env("EMAIL_SENDING_ENABLED") === "true") {
    throw new Error("UNSUBSCRIBE_SECRET must be set when EMAIL_SENDING_ENABLED=true (unsubscribe links would be forgeable).");
  }
  return "harbour-dev-unsubscribe-secret";
}

/** A signature over `payload` for another feature that needs the one server
 *  signing secret (the sign-in device cookie); callers keep their payloads
 *  distinct with a prefix. */
export function signPayload(payload: string): string {
  return createHmac("sha256", unsubscribeSecret()).update(payload).digest("base64url");
}

// A bare member id signs the "all marketing" link; `${memberId}:${category}`
// signs a category-scoped one, so a category token can't be replayed to opt the
// member out of everything (or vice versa).
export function unsubscribeToken(memberId: string, category?: string): string {
  const payload = category ? `${memberId}:${category}` : memberId;
  return createHmac("sha256", unsubscribeSecret()).update(payload).digest("base64url").slice(0, 32);
}

export function verifyUnsubscribe(memberId: string, token: string, category?: string): boolean {
  const expected = unsubscribeToken(memberId, category);
  if (!token || token.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

/** Absolute-path unsubscribe URL for a member (used in email footers). With a
 *  category, one click removes them from just that category; without, from all
 *  marketing. */
export function unsubscribePath(memberId: string, category?: string): string {
  const t = unsubscribeToken(memberId, category);
  return category ? `/unsubscribe?m=${memberId}&c=${encodeURIComponent(category)}&t=${t}` : `/unsubscribe?m=${memberId}&t=${t}`;
}

// The "manage email preferences" link in email footers opens a no-sign-in page
// (best practice — lower friction than a login, and it reduces full opt-outs).
// A distinct `:prefs` purpose so a preferences link can't double as an
// unsubscribe-all token.
export function emailPreferencesToken(memberId: string): string {
  return createHmac("sha256", unsubscribeSecret()).update(`${memberId}:prefs`).digest("base64url").slice(0, 32);
}

export function verifyEmailPreferences(memberId: string, token: string): boolean {
  const expected = emailPreferencesToken(memberId);
  if (!token || token.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

// The download link a CPD certificate email carries to somebody who cannot
// sign in, a contact with no password (services/cpd-certificates.ts).
// Signed over the person AND the event, with its own purpose, so it opens that
// one certificate and doubles as neither link above.
export function certificateLinkToken(memberId: string, eventId: string): string {
  return createHmac("sha256", unsubscribeSecret()).update(`${memberId}:${eventId}:cpd-certificate`).digest("base64url").slice(0, 32);
}

export function verifyCertificateLink(memberId: string, eventId: string, token: string): boolean {
  const expected = certificateLinkToken(memberId, eventId);
  if (!token || token.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

// The link a speaker's note carries on a catered event that asks for dietary
// requirements (services/event-dietary.ts): signed over the person AND the
// event, with its own purpose, so it opens that one answer and nothing else.
export function dietaryLinkToken(memberId: string, eventId: string): string {
  return createHmac("sha256", unsubscribeSecret()).update(`${memberId}:${eventId}:dietary`).digest("base64url").slice(0, 32);
}

export function verifyDietaryLink(memberId: string, eventId: string, token: string): boolean {
  const expected = dietaryLinkToken(memberId, eventId);
  if (!token || token.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

// The link an event's feedback email carries (services/event-feedback.ts):
// signed over the person AND the event, with its own purpose, so it opens that
// one person's form for that one event and nothing else.
export function feedbackLinkToken(memberId: string, eventId: string): string {
  return createHmac("sha256", unsubscribeSecret()).update(`${memberId}:${eventId}:feedback`).digest("base64url").slice(0, 32);
}

export function verifyFeedbackLink(memberId: string, eventId: string, token: string): boolean {
  const expected = feedbackLinkToken(memberId, eventId);
  if (!token || token.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

// The link a mailing-list sign-up's confirmation email carries. The sign-up
// itself travels inside it, sealed with AES-256-GCM under a key of its own
// purpose, so an unconfirmed address is stored nowhere and the link reads as
// noise in any log it lands in. GCM authenticates as well as hides: an edited
// link fails to open.
export type MailingListSignup = { email: string; firstName: string; lastName: string; source: string };
export const SIGNUP_LINK_DAYS = 7;

const signupKey = (): Buffer => createHash("sha256").update(`${unsubscribeSecret()}:mailing-list-signup`).digest();

export function sealSignup(s: MailingListSignup, now: Date = new Date()): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", signupKey(), iv);
  const plain = JSON.stringify([s.email, s.firstName, s.lastName, s.source, Math.floor(now.getTime() / 1000)]);
  const sealed = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
}

export function openSignup(token: string, now: Date = new Date()): { ok: true; signup: MailingListSignup } | { ok: false; reason: "invalid" | "expired" } {
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.length <= 28) return { ok: false, reason: "invalid" };
    const decipher = createDecipheriv("aes-256-gcm", signupKey(), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    const [email, firstName, lastName, source, issued] = JSON.parse(plain) as unknown[];
    if (typeof email !== "string" || typeof firstName !== "string" || typeof lastName !== "string" || typeof source !== "string" || typeof issued !== "number") {
      return { ok: false, reason: "invalid" };
    }
    if (now.getTime() / 1000 - issued > SIGNUP_LINK_DAYS * 24 * 60 * 60) return { ok: false, reason: "expired" };
    return { ok: true, signup: { email, firstName, lastName, source } };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

/** Absolute-path preferences URL for a member (token-authenticated, no sign-in). */
export function emailPreferencesPath(memberId: string): string {
  return `/email-preferences?m=${memberId}&t=${emailPreferencesToken(memberId)}`;
}

/** The marketing email footer links for a member + category: a category-scoped
 *  one-click unsubscribe and a no-sign-in "Manage email preferences" link. Both
 *  absolute (for use in email HTML).
 *
 *  The unsubscribe names the category as the member's own switch names it
 *  ("Unsubscribe from Events" turns off the switch labelled Events), never a
 *  lowercased copy of that label.
 *
 *  🛑 NO UNSUBSCRIBE FROM A CATEGORY THE MEMBER IS NOT OFFERED. Direct messages
 *  (`ad-hoc`) are not a choice (`memberSelectable` in lib/email-prefs.ts), so an
 *  opt-out from them never stops a send (`subscribedToCategory`), and a link
 *  promising one would confirm something untrue. Such mail keeps the
 *  preferences link only. */
export function marketingFooterLinks(memberId: string, category: string): { unsubscribe?: { url: string; label: string }; preferencesUrl: string } {
  const base = baseUrl();
  const preferencesUrl = `${base}${emailPreferencesPath(memberId)}`;
  if (!isMemberSelectable(category)) return { preferencesUrl };
  return {
    unsubscribe: { url: `${base}${unsubscribePath(memberId, category)}`, label: emailCategoryLabel(category) },
    preferencesUrl,
  };
}
