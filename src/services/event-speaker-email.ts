import { and, eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, emailChangeRequests, erasedPeople, eventPeople, eventSpeakerEmails, events, memberRoles, members, memberships, passwordResetTokens } from "../db/schema/index.js";
import { isEmailAddress } from "../lib/email-address.js";
import { UUID_RE } from "../lib/ids.js";
import { recordUse } from "./agent-people-changes.js";
import { assertCan, ServiceError, type Actor } from "./authz.js";
import { isUniqueViolation } from "./db-retry.js";
import { assertEventAccess, assertEventsChange } from "./event-access.js";
import { emailFingerprint } from "./member-erase.js";
import { countLookup } from "./people-lookup.js";

// A MISTYPED NEW SPEAKER'S ADDRESS, corrected from the event's editor by the
// person who added it (1 Jan 2027). The address only: no removal and no
// other field. Never a key's: a sign-in email changes on screen.
//
// 🛑 ONLY THEIR OWN, ONLY FROM THAT EVENT, ONLY WHILE THEY ARE ON IT AND
// NOTHING ELSE USES THE RECORD. All of it is asked inside the change's
// transaction, with the record's row locked. The lock holds off a change to
// that row and a new row pointing at it by foreign key until the commit; it
// does not hold off a change to a row that already points at it.

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export const SPEAKER_RECORD_IN_USE = "This record is in use. Someone who edits People can change the address.";
export const SPEAKER_ADDRESS_HELD = "Someone in Harbour already has that address.";
const ADDRESS_REFUSED = "That address can’t be used.";

async function assertEditor(actor: Actor, eventId: string): Promise<void> {
  assertEventsChange(actor);
  assertCan(actor, "person.basic", "read");
  if (actor?.viaKey) throw new ServiceError("forbidden", "A sign-in email is changed in Harbour, signed in.");
  await assertEventAccess(actor, eventId, "write");
}

/** Their address while `actor` may correct it from this event, else why not. */
async function correctable(actor: Actor, eventId: string, memberId: string, ex: Executor, lock = false): Promise<{ email: string; name: string | null } | null> {
  if (!actor?.id || !UUID_RE.test(eventId) || !UUID_RE.test(memberId)) return null;
  // Added by them, for this event: the one question most cards stop at.
  const [added] = await ex
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.action, "member.created"), eq(auditLog.subjectId, memberId), eq(auditLog.actorId, actor.id), sql`${auditLog.detail}->>'eventId' = ${eventId}`))
    .limit(1);
  if (!added) return null;
  const query = ex.select({ email: members.email, name: members.fullName, deletedAt: members.deletedAt, filingState: members.filingState }).from(members).where(eq(members.id, memberId));
  const [person] = await (lock ? query.for("update") : query);
  if (!person || person.deletedAt || person.filingState !== "contact") return null;
  const [onEvent] = await ex.select({ id: eventPeople.id }).from(eventPeople).where(and(eq(eventPeople.eventId, eventId), eq(eventPeople.memberId, memberId))).limit(1);
  if (!onEvent) return null;
  // A staff role, a join not yet paid or a record merged into this one is no
  // use to a merge, and is here. So is an address somebody else has since set.
  const [mergedIn] = await ex.select({ id: members.id }).from(members).where(eq(members.mergedIntoId, memberId)).limit(1);
  const [role] = await ex.select({ id: memberRoles.memberId }).from(memberRoles).where(eq(memberRoles.memberId, memberId)).limit(1);
  const [joining] = await ex.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, memberId)).limit(1);
  const [changed] = await ex
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.action, "member.email_changed"), eq(auditLog.subjectId, memberId), sql`(${auditLog.actorId} is distinct from ${actor.id} or ${auditLog.detail}->>'eventId' is distinct from ${eventId})`))
    .limit(1);
  if (mergedIn || role || joining || changed || (await recordUse(memberId, ex, { eventId, actorId: actor.id }))) return null;
  return { email: person.email, name: person.name };
}

/** The address to offer for correction on a speaker's card, or null. */
export async function correctableSpeakerEmail(actor: Actor, eventId: string, memberId: string): Promise<string | null> {
  await assertEditor(actor, eventId);
  return (await correctable(actor, eventId, memberId, db))?.email ?? null;
}

/**
 * Correct it. What was on its way to the old address: any password or sign-in
 * link stops working, and the old address's Zoom place is cancelled. A
 * briefing already sent cannot be recalled; it goes to the new address.
 */
export async function correctSpeakerEmail(actor: Actor, input: { eventId?: unknown; memberId?: unknown; email?: unknown }): Promise<{ email: string }> {
  const eventId = typeof input.eventId === "string" ? input.eventId : "";
  const memberId = typeof input.memberId === "string" ? input.memberId : "";
  await assertEditor(actor, eventId);
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!isEmailAddress(email) || email.length > 254) throw new ServiceError("invalid", "A valid email address is required.");
  // Counted as a search: otherwise addresses could be tried without limit.
  await countLookup(actor?.id);

  const mailingList = await import("./mailchimp-sync.js");
  let done: { previous: string; audience: string | null; auditId: string | undefined } | null;
  try {
    done = await db.transaction(async (tx) => {
      const person = await correctable(actor, eventId, memberId, tx, true);
      if (!person) throw new ServiceError("invalid", SPEAKER_RECORD_IN_USE);
      if (person.email === email) return null;
      const [holder] = await tx.select({ id: members.id, deletedAt: members.deletedAt }).from(members).where(eq(members.email, email)).limit(1);
      if (holder && holder.id !== memberId) throw new ServiceError("invalid", holder.deletedAt ? ADDRESS_REFUSED : SPEAKER_ADDRESS_HELD);
      const [erased] = await tx.select({ id: erasedPeople.id }).from(erasedPeople).where(eq(erasedPeople.emailSha256, emailFingerprint(email))).limit(1);
      if (erased) throw new ServiceError("invalid", ADDRESS_REFUSED);

      const audience = await mailingList.formerAddressAudience(person.email, email);
      if (audience) await mailingList.rememberFormerAddress(tx, audience, memberId, person.email);
      // The old address's confirmation says nothing about a new one; a change
      // of case alone is the same inbox.
      const unproved = person.email.trim().toLowerCase() === email ? {} : { emailVerifiedAt: null };
      await tx.update(members).set({ email, ...unproved, updatedAt: new Date() }).where(eq(members.id, memberId));
      // Nothing sent to the old address may open this record.
      await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.memberId, memberId));
      await tx.delete(emailChangeRequests).where(eq(emailChangeRequests.memberId, memberId));
      // Only the briefing is sent again; the day-before email's job sends once.
      await tx.delete(eventSpeakerEmails).where(and(eq(eventSpeakerEmails.eventId, eventId), eq(eventSpeakerEmails.kind, "briefing"), eq(eventSpeakerEmails.recipientKey, memberId)));
      const { recordAuditIn } = await import("./audit.js");
      const auditId = await recordAuditIn(tx, { actor, action: "member.email_changed", subjectId: memberId, subjectLabel: person.name ?? person.email, detail: { eventId } });
      return { previous: person.email, audience, auditId };
    });
  } catch (err) {
    // Somebody else took the address since it was looked up.
    if (isUniqueViolation(err)) throw new ServiceError("invalid", SPEAKER_ADDRESS_HELD);
    throw err;
  }
  if (!done) return { email };

  // Saved: nothing from here fails the correction. The superadmins are told
  // when it is a staff sign-in, as for any email change (never one here).
  const { announceAudit } = await import("./audit.js");
  void announceAudit(done.auditId, "member.email_changed");
  if (done.audience) await mailingList.archiveFormerAddresses(memberId);
  // Asked whether or not the briefing went: a send that failed or was not
  // confirmed may still have registered the old address. On its own: Zoom
  // failing must not hold back the briefing.
  try {
    const [ev] = await db.select({ meetingId: events.zoomMeetingId }).from(events).where(eq(events.id, eventId)).limit(1);
    const { cancelRegistrant, isZoomConfigured } = await import("./zoom.js");
    if (ev?.meetingId && (await isZoomConfigured())) {
      const cancelled = await cancelRegistrant(ev.meetingId, done.previous);
      if (!cancelled.ok) console.warn(`event ${eventId}: the old address keeps its Zoom place (${cancelled.reason})`);
    }
  } catch (err) {
    console.warn(`event ${eventId}: cancelling the old address's Zoom place`, err);
  }
  try {
    const { sendSpeakerBriefings } = await import("./event-speaker-emails.js");
    await sendSpeakerBriefings(eventId);
  } catch (err) {
    console.warn(`event ${eventId}: sending the briefing to a corrected address`, err);
  }
  return { email };
}
