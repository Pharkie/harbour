import { createHash, randomBytes } from "node:crypto";

import { and, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { authCredentials, emailChangeRequests, memberCommunications, members, passwordResetTokens } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { ORG_CONTACT_EMAIL } from "../lib/org.js";
import { EMAIL_CHANGE_TTL_MS, TOKEN_TTL_BY_PURPOSE } from "../lib/reset-links.js";
import { recordAudit } from "./audit.js";
import type { Actor } from "./authz.js";
import { consume } from "./rate-limit.js";
import { sendSystemEmail } from "./system-emails.js";

// A member changing their own sign-in email.
//
// 🛑 THE NEW ADDRESS IS PROVED BEFORE IT TAKES EFFECT. `updateOwnProfile` never
// writes `members.email` from the member's side: it calls `requestEmailChange`,
// which sends a link to the NEW address, and the old address keeps working until
// that link is opened by the member, signed in. Then the old address is told.
//
// Without it, a session left open would be a permanent takeover (change the
// email, then "Forgotten your password?" mails the new one), and any account
// could take a not-yet-imported member's address and be handed their WordPress
// record by the importer's by-email match.
//
// Staff, or an API key, changing a member's email on the record
// (services/members-update.ts) is not this path: it is immediate and audited
// there, and the new address is then asked to confirm it
// (`sendAddressConfirm`). Confirming records `emailVerifiedAt`, which free-year
// approval, `addressProved` and an API key's `assertMailable` read. Both paths tell the old address
// (`noticeOldAddress`).

const tokenId = (token: string): string => createHash("sha256").update(token).digest("hex");

/** Requests per member per hour. Each one emails an address the member typed,
 *  so a script on a signed-in session must not turn it into a mailer. */
const REQUESTS_PER_HOUR = 5;

export type EmailChangeRequested = { ok: true; path: string; emailed: boolean } | { ok: false; reason: "too_many" | "unproven" };

/**
 * Has anybody proved this record's address? A sign-in credential (a password is
 * first set from a link emailed to the address; a session with none cannot add
 * one, `changeOwnPassword`), or a confirmation link opened (`emailVerifiedAt`).
 *
 * 🛑 A RECORD NOBODY HAS PROVED DOES NOT MOVE ITS SIGN-IN ADDRESS. Such a record
 * was made from an address somebody typed (a guest payment or booking), so a
 * session on it proves nothing about the address's owner. Moving the address
 * would hand the record, and everything the owner later pays for under it, to
 * whoever holds the session, and spend the owner's unused links (below).
 */
async function addressProved(memberId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        eq(members.id, memberId),
        or(isNotNull(members.emailVerifiedAt), sql`exists (select 1 from ${authCredentials} where ${authCredentials.memberId} = ${members.id})`),
      ),
    )
    .limit(1);
  return row != null;
}

/**
 * Send the confirmation link to `newEmail`. The caller has already checked the
 * address's format and that no other member holds it.
 *
 * One live request per member: a second replaces the first, so the last address
 * typed is the one that can take effect, and a typo is corrected by typing it
 * again.
 */
export async function requestEmailChange(memberId: string, newEmail: string, now: Date = new Date()): Promise<EmailChangeRequested> {
  if (!(await consume(`email-change:${memberId}`, REQUESTS_PER_HOUR, 60 * 60))) return { ok: false, reason: "too_many" };
  if (!(await addressProved(memberId))) return { ok: false, reason: "unproven" };
  await db.delete(emailChangeRequests).where(eq(emailChangeRequests.memberId, memberId));
  const token = randomBytes(32).toString("base64url");
  await db.insert(emailChangeRequests).values({ id: tokenId(token), memberId, newEmail, expiresAt: new Date(now.getTime() + EMAIL_CHANGE_TTL_MS) });
  const path = `/confirm-email/${token}`;
  // No name in it: the name is whatever the account typed, and this goes to an
  // address it typed too, so a greeting would let any account put its own
  // words into an email from the Society to anybody.
  const { result } = await sendSystemEmail("email-change-confirm", newEmail, { ctaUrl: `${baseUrl()}${path}` });
  return { ok: true, path, emailed: result.ok };
}

/** The address a member has asked to change to and not yet confirmed, if any. */
export async function pendingEmailChange(memberId: string, now: Date = new Date()): Promise<string | null> {
  const [row] = await db
    .select({ newEmail: emailChangeRequests.newEmail })
    .from(emailChangeRequests)
    .where(and(eq(emailChangeRequests.memberId, memberId), isNull(emailChangeRequests.usedAt), gt(emailChangeRequests.expiresAt, now)))
    .limit(1);
  return row?.newEmail ?? null;
}

export type EmailChangeView = { state: "invalid" } | { state: "sign_in" | "other_account" | "changed"; newEmail: string };

/**
 * Follow the link in "Confirm your new email address".
 *
 * 🛑 ONLY THE MEMBER WHO ASKED. The link proves the new inbox; being signed in
 * as the member proves the account. Signed out, the page asks them to sign in
 * (with the address that still works) and comes back; signed in as anybody else,
 * nothing changes. A mail scanner that opens the link is signed out, so it
 * cannot use it up, and a stranger whose address was mistyped cannot take the
 * account by opening it.
 *
 * Used once: a second visit by the same member shows the change as made.
 */
export async function confirmEmailChange(actor: Actor, token: string, now: Date = new Date()): Promise<EmailChangeView> {
  if (!token || token.length > 200) return { state: "invalid" };
  const [r] = await db
    .select({
      memberId: emailChangeRequests.memberId,
      newEmail: emailChangeRequests.newEmail,
      expiresAt: emailChangeRequests.expiresAt,
      usedAt: emailChangeRequests.usedAt,
      oldEmail: members.email,
      firstName: members.firstName,
    })
    .from(emailChangeRequests)
    .innerJoin(members, eq(members.id, emailChangeRequests.memberId))
    .where(and(eq(emailChangeRequests.id, tokenId(token)), isNull(members.deletedAt)))
    .limit(1);
  if (!r) return { state: "invalid" };
  if (r.usedAt) return actor?.id === r.memberId ? { state: "changed", newEmail: r.newEmail } : { state: "invalid" };
  if (r.expiresAt.getTime() < now.getTime()) return { state: "invalid" };
  if (!actor?.id) return { state: "sign_in", newEmail: r.newEmail };
  if (actor.id !== r.memberId) return { state: "other_account", newEmail: r.newEmail };
  if (!(await addressProved(r.memberId))) return { state: "invalid" };

  // Somebody else may have taken the address since it was asked for (a guest
  // booking makes a record too). The unique index would refuse the write, so
  // ask first and answer it as a spent link; the details page then names the
  // clash if they type it again.
  const [clash] = await db.select({ id: members.id }).from(members).where(and(eq(members.email, r.newEmail), ne(members.id, r.memberId))).limit(1);
  if (clash) return { state: "invalid" };

  const { formerAddressAudience, rememberFormerAddress, archiveFormerAddresses } = await import("./mailchimp-sync.js");
  const audience = await formerAddressAudience(r.oldEmail, r.newEmail);
  const changed = await db
    .transaction(async (tx) => {
      const [spent] = await tx
        .update(emailChangeRequests)
        .set({ usedAt: now })
        .where(and(eq(emailChangeRequests.id, tokenId(token)), isNull(emailChangeRequests.usedAt)))
        .returning({ id: emailChangeRequests.id });
      if (!spent) return false;
      const [updated] = await tx.update(members).set({ email: r.newEmail, updatedAt: now })
        .where(and(eq(members.id, r.memberId), eq(members.email, r.oldEmail), isNull(members.deletedAt))).returning({ id: members.id });
      if (!updated) throw new Error("The sign-in email changed.");
      if (audience) await rememberFormerAddress(tx, audience, r.memberId, r.oldEmail);
      // A link sent to the old address must not outlive it.
      await tx.delete(passwordResetTokens).where(and(eq(passwordResetTokens.memberId, r.memberId), inArray(passwordResetTokens.purpose, ["reset", "set-password", "welcome", "verify", "confirm-address", "restore"])));
      return true;
    })
    .catch(() => false);
  if (!changed) return { state: "invalid" };

  if (audience) await archiveFormerAddresses(r.memberId);

  // The same verb staff changes write, and like theirs no addresses: the audit
  // answers "who changed the sign-in address", and erasure has one place to
  // reach for the addresses themselves.
  await recordAudit({ actor, action: "member.email_changed", subjectId: r.memberId, detail: { via: "confirm-link" }, noticeAlsoTo: r.oldEmail ? [r.oldEmail] : [] });

  await noticeOldAddress({ memberId: r.memberId, firstName: r.firstName, oldEmail: r.oldEmail, newEmail: r.newEmail });
  const { resendVerifyAfterAddressChange } = await import("./free-year.js");
  await resendVerifyAfterAddressChange(r.memberId);
  return { state: "changed", newEmail: r.newEmail };
}

/**
 * "Your sign-in email has changed", to the address the member signed in with
 * before, however it changed: confirmed by the member, or changed on the record
 * by staff or an API key. A takeover that moves the address raises the alarm in
 * the inbox it moved away from.
 *
 * Nothing when there was no old address, or when only its case changed.
 * Best-effort: the change has happened whether or not the notice goes. On the
 * member's timeline only once SES has taken it.
 */
export async function noticeOldAddress(m: { memberId: string; firstName: string | null; oldEmail: string | null; newEmail: string }): Promise<void> {
  const oldEmail = m.oldEmail?.trim() ?? "";
  if (!oldEmail || oldEmail.toLowerCase() === m.newEmail.trim().toLowerCase()) return;
  try {
    const { result, subject } = await sendSystemEmail("email-changed", oldEmail, { vars: { first_name: m.firstName ?? "", new_email: m.newEmail, contact_email: ORG_CONTACT_EMAIL } });
    if (result.ok) {
      await db.insert(memberCommunications).values({ memberId: m.memberId, channel: "email", kind: "email-changed", subject, body: "Sent to the previous sign-in address when the sign-in email changed.", sentBy: "system" });
    }
  } catch (e: unknown) {
    console.error("[email-change] notice to the old address failed", e);
  }
}

/**
 * "Confirm your email address", to the address now on the record, after staff
 * changed it. Using the link (`verifyEmailToken`) is the proof the mailing list
 * waits for (services/mailchimp-sync.ts, `provedSql`). One live link per person,
 * and a further change of address ends it. Nothing for an archived record.
 * Never throws: the address has already changed.
 */
export async function sendAddressConfirm(memberId: string): Promise<void> {
  try {
    const [m] = await db.select({ email: members.email, firstName: members.firstName }).from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt), ne(members.filingState, "archived"))).limit(1);
    if (!m) return;
    await db.delete(passwordResetTokens).where(and(eq(passwordResetTokens.memberId, memberId), eq(passwordResetTokens.purpose, "confirm-address")));
    const token = randomBytes(32).toString("base64url");
    await db.insert(passwordResetTokens).values({ id: tokenId(token), memberId, purpose: "confirm-address", sentTo: m.email, expiresAt: new Date(Date.now() + TOKEN_TTL_BY_PURPOSE["confirm-address"]) });
    const { result, subject } = await sendSystemEmail("address-confirm", m.email, { vars: { first_name: m.firstName }, ctaUrl: `${baseUrl()}/verify-email/${token}` });
    if (result.ok) {
      await db.insert(memberCommunications).values({ memberId, channel: "email", kind: "address-confirm", subject, body: "Sent to the new address to confirm it.", sentBy: "system" });
    }
  } catch (e: unknown) {
    console.error("[email-change] no confirmation link to the new address", e);
  }
}
