import { and, asc, eq, inArray, isNull, lt, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventSaleOver } from "../lib/event-attendance.js";
import { liveUntil } from "./event-attendance-sql.js";
import { eventTickets, eventWaitingList, memberCommunications, events, members } from "../db/schema/index.js";
import { forKey } from "../lib/api-key-grants.js";
import { isEmailAddress } from "../lib/email-address.js";
import { WELCOME_UNCONFIRMED } from "../lib/welcome-reminders.js";
import { baseUrl } from "../lib/env.js";
import { placesLeft, typeBooked } from "../lib/event-capacity.js";
import { placeFor } from "../lib/event-waiting-list.js";
import { eventWhen } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import type { Actor } from "./authz.js";
import { recordAudit } from "./audit.js";
import { claimEmail, sendClaimedEmail } from "./email-claim.js";
import { editableEmailDef } from "../lib/system-email-templates.js";
import { type MissedEmail, tellStaffMissed } from "./refused-email-notice.js";
import { assertEventAccess } from "./event-access.js";
import { loadEventForEmail } from "./event-reminders.js";
import { findOrCreatePerson, getEventById, type EventDetail } from "./events.js";
import { hasCurrentMembership, isCurrentMember } from "./membership-check.js";
import { nameOf } from "../lib/member-name.js";

// ── "Email me if a place comes up" ───────────────────────────────────────────
//
// For every event, not only conferences. It is NOT a waiting list: nobody is
// in a queue and no place is ever kept for anybody. Internally the table and
// this file keep the name `event_waiting_list`; nothing a member, a guest or
// the office reads says it.
//
//  - When no place is left for the reader, the booking panel offers "Email me
//    if a place comes up": a signed-in reader asks in one press, a guest gives
//    a name and an email. "No place for the reader" is the room being full, or
//    only their own rates being at their limits (lib/event-waiting-list.ts).
//  - When a place comes back (a booking cancelled, or a paid place whose
//    30-minute hold ran out unpaid), EVERYBODY who asked and can now book is
//    emailed that a place is available, with a link to book it.
//  - 🛑 NOTHING IS HELD FOR ANYBODY. They book the ordinary way and whoever
//    books first gets it, and the panel and the email both say so. There is no
//    order to keep, so there is none: the office's view has no positions.
//  - At most one such email per person per event per day (`notified_at`, the
//    last one sent): several places returning together are one email, not a
//    burst.
//  - They come off when they book, when staff take them off, or when the event
//    starts.

export type WaitingListReason = "not_found" | "past" | "cancelled" | "booking_closed" | "members_only" | "need_contact" | "bad_email" | "not_full";

/**
 * Has one reader a place to book here? The booking panel's question
 * (lib/event-waiting-list.ts `placeFor`), asked of the real numbers rather than
 * the stand-ins the public page is handed: "full" means no type THIS reader may
 * book has room, which is the room being full OR only their own rates being at
 * their limits.
 *
 * A type's places are counted by its ID (`typeBooked`), as the event page and
 * the booking check count them: a type renamed after people booked it still
 * has their places taken.
 */
const readerPlace = (ev: EventDetail, isMember: boolean) =>
  placeFor(ev.tiers, isMember, (t) => typeBooked(ev.bookedByType, t), { capacity: ev.capacity, booked: ev.booked });

/**
 * JOIN. A signed-in reader joins as themselves; a guest is found or made a
 * contact from the email they give, as a guest booking is, so every entry is a
 * person and erasure reaches it through the one foreign key.
 *
 * Idempotent: asking twice is still one request, from the first
 * time. And a guest's answer is the same whether or not the address was on the
 * list already, so the form cannot be used to find out who is waiting for what.
 */
export async function joinWaitingList(actor: Actor, eventId: string, input: { name?: string; email?: string }): Promise<{ ok: true } | { ok: false; reason: WaitingListReason }> {
  if (!UUID_RE.test(eventId)) return { ok: false, reason: "not_found" };
  const ev = await getEventById(eventId);
  if (!ev) return { ok: false, reason: "not_found" };
  if (ev.cancelled) return { ok: false, reason: "cancelled" };
  if (!ev.bookingOpen) return { ok: false, reason: "booking_closed" };
  if (eventSaleOver(ev, new Date())) return { ok: false, reason: "past" };
  // Waiting for a place you could not book anyway is no place at all; the panel
  // does not offer it, and this is the authority behind that.
  const isMember = await isCurrentMember(actor);
  if (ev.memberOnly && !isMember) return { ok: false, reason: "members_only" };
  // Only a reader with no place to book has a list. The panel offers it only
  // then; a place that came back between the page loading and the press is a
  // place to book.
  const place = readerPlace(ev, isMember);
  if (place === "open") return { ok: false, reason: "not_full" };
  // No rate here is theirs at all: a members' rate to a visitor, or rates that
  // have closed. A place coming back would not help them.
  if (place === "none") return { ok: false, reason: !isMember && ev.tiers.some((t) => t.audience === "members") ? "members_only" : "booking_closed" };

  const memberId = actor?.id ?? null;
  const email = input.email?.trim() ?? "";
  if (!memberId) {
    if (!email) return { ok: false, reason: "need_contact" };
    if (!isEmailAddress(email)) return { ok: false, reason: "bad_email" };
  }
  await db.transaction(async (tx) => {
    const personId = memberId ?? (await findOrCreatePerson(tx, email, input.name?.trim() || null));
    await tx.insert(eventWaitingList).values({ eventId, memberId: personId }).onConflictDoNothing();
  });
  return { ok: true };
}

/** Is this signed-in reader on the event's waiting list? The panel leads with it. */
export async function isOnWaitingList(eventId: string, memberId: string | null | undefined): Promise<boolean> {
  if (!memberId || !UUID_RE.test(eventId)) return false;
  const [row] = await db
    .select({ id: eventWaitingList.id })
    .from(eventWaitingList)
    .where(and(eq(eventWaitingList.eventId, eventId), eq(eventWaitingList.memberId, memberId)))
    .limit(1);
  return !!row;
}

/**
 * BOOKED: off the list. Called by `bookEvent` with the seats it has just
 * written; each is its own person's (the booker's, and each guest's), so
 * everybody the booking seats comes off, a guest booked by a friend included.
 *
 * A paid place leaves the list when it is booked, not when it is paid for: the
 * place is held for them from that moment. If they then let the hold run out,
 * the "still want to come?" email is the next thing they hear
 * (services/event-seat-hold.ts), and the list is there to join again.
 */
export async function leaveWaitingListOnBooking(eventId: string, ticketIds: readonly string[]): Promise<void> {
  if (ticketIds.length === 0 || !UUID_RE.test(eventId)) return;
  const people = (await db.select({ memberId: eventTickets.memberId }).from(eventTickets).where(inArray(eventTickets.id, [...ticketIds]))).map((t) => t.memberId).filter((id): id is string => id != null);
  if (people.length === 0) return;
  await db.delete(eventWaitingList).where(and(eq(eventWaitingList.eventId, eventId), inArray(eventWaitingList.memberId, people)));
}

/** At most one "a place is available" per person per event in this long. A
 *  rolling day rather than a calendar one, so two places returning either side
 *  of midnight are still one email. */
export const PLACE_EMAIL_GAP_MS = 24 * 60 * 60_000;

/**
 * A PLACE HAS COME BACK: email everybody who asked and can now book one.
 *
 * `places` is how many came back, and matters only when it is none in effect:
 * an event can be over-booked (a total lowered after people booked), and a
 * cancellation there frees nothing, so nobody is told about a place that does
 * not exist. Nothing is sent for an event that is cancelled, closed,
 * unpublished or has started.
 *
 * 🛑 "CAN NOW BOOK ONE" IS ASKED OF EACH PERSON. With a type's own "At most N
 * places", a Standard place coming back is no use to a member whose rate is
 * Member, and "a place is available" would be untrue to them. So each person
 * is asked the booking panel's own question (`readerPlace`), and somebody who
 * still has nothing to book hears when something they can book comes back.
 *
 * 🛑 THE CLAIM COMES BEFORE THE SEND. The chosen rows are stamped `notified_at`
 * only where it is empty or more than a day old, in one statement, so a
 * cancellation and an expired hold landing together cannot both email the same
 * person: the second finds the stamp and claims nobody. A send that does not
 * leave (email dormant, or a fault) puts the old stamp back, so the office's
 * view never says "emailed" about an email that was not.
 *
 * Returns how many were emailed.
 */
export async function offerReturnedPlaces(eventId: string, places: number, now: Date = new Date()): Promise<number> {
  if (!UUID_RE.test(eventId) || !(places > 0)) return 0;
  const ev = await getEventById(eventId);
  if (!ev || ev.cancelled || !ev.bookingOpen || eventSaleOver(ev, now)) return 0;
  if ((placesLeft({ capacity: ev.capacity, booked: ev.booked }) ?? places) <= 0) return 0;

  const dayAgo = new Date(now.getTime() - PLACE_EMAIL_GAP_MS);
  const due = or(isNull(eventWaitingList.notifiedAt), lt(eventWaitingList.notifiedAt, dayAgo));
  const asked = await db
    .select({ id: eventWaitingList.id, memberId: eventWaitingList.memberId, notifiedAt: eventWaitingList.notifiedAt })
    .from(eventWaitingList)
    .innerJoin(members, and(eq(members.id, eventWaitingList.memberId), isNull(members.deletedAt)))
    .where(and(eq(eventWaitingList.eventId, eventId), due));
  const chosen: string[] = [];
  for (const w of asked) {
    const isMember = await hasCurrentMembership(w.memberId, now);
    if (ev.memberOnly && !isMember) continue;
    if (readerPlace(ev, isMember) === "open") chosen.push(w.id);
  }
  if (chosen.length === 0) return 0;
  const before = new Map(asked.map((w) => [w.id, w.notifiedAt]));
  const rows = await db
    .update(eventWaitingList)
    .set({ notifiedAt: now })
    .where(and(inArray(eventWaitingList.id, chosen), due))
    .returning({ id: eventWaitingList.id, member_id: eventWaitingList.memberId });
  if (rows.length === 0) return 0;

  const context = await loadEventForEmail(eventId);
  if (!context) return 0;
  const online = context.format === "online" || context.format === "hybrid";
  const { resolveSystemEmail } = await import("./system-emails.js");
  let sent = 0;
  const refused: MissedEmail[] = [];
  const unconfirmed: MissedEmail[] = [];
  const couldNot = { one: "A waiting list email couldn’t be sent", many: "Waiting list emails couldn’t be sent" };
  const notConfirmed = { one: "A waiting list email is not confirmed as sent", many: "Waiting list emails are not confirmed as sent" };
  for (const row of rows) {
    const [m] = await db.select({ email: members.email, first: members.firstName }).from(members).where(eq(members.id, row.member_id)).limit(1);
    let owed = true;
    if (m?.email) {
      const opts = {
        vars: {
          first_name: m.first,
          event_title: context.title,
          event_when: eventWhen(context.startsAt, context.endsAt),
          where: context.venue ?? (online ? "Online" : "To be confirmed"),
        },
        ctaUrl: `${baseUrl()}/events/${context.slug}#event-booking-panel`,
      };
      // The timeline row is claimed before the send (services/email-claim.ts).
      // One try: staff are told of one that did not go.
      const ref = claimRef(row.id, now);
      // Until the subject is known, a notice names the email as System emails does.
      let subject = `${editableEmailDef("waiting-list-place")!.name}: ${context.title}`;
      try {
        ({ subject } = await resolveSystemEmail("waiting-list-place", opts));
        const claimId = await claimEmail({ memberId: row.member_id, kind: "waiting-list-place", subject, externalRef: ref });
        if (claimId) {
          const { outcome } = await sendClaimedEmail(claimId, "waiting-list-place", m.email, opts);
          if (outcome === "sent") sent += 1;
          if (outcome === "refused") refused.push({ memberId: row.member_id, subject, once: `waiting-list-place:${eventId}` });
          if (outcome === "unanswered" || outcome === "unsent") unconfirmed.push({ memberId: row.member_id, subject, once: ref });
          owed = outcome === "refused" || outcome === "unsent" || outcome === "dormant";
        }
      } catch (e) {
        // Nothing left for this one: the others are still sent to.
        console.error(`[waiting-list] ${eventId}: not sent (${e instanceof Error ? e.message : String(e)})`);
        unconfirmed.push({ memberId: row.member_id, subject, once: ref });
      }
    }
    // Nothing left, so they are still owed the email. One that may have keeps
    // its stamp: the same place is not offered to them twice.
    if (owed) await db.update(eventWaitingList).set({ notifiedAt: before.get(row.id) ?? null }).where(eq(eventWaitingList.id, row.id));
  }
  await tellStaffMissed("refused", couldNot, refused);
  await tellStaffMissed("unconfirmed", notConfirmed, unconfirmed);
  return sent;
}

/** The timeline row of one person's offer. */
const claimRef = (rowId: string, at: Date): string => `waiting-list-place:${rowId}:${at.getTime()}`;

/**
 * THE EVENT HAS STARTED: everybody still waiting leaves the list. Daily, from
 * the job runner. Nothing reads a started event's list (the panel is closed and
 * the staff list is empty), so this is data kept no longer than it is useful.
 */
export async function clearStartedWaitingLists(now: Date = new Date()): Promise<number> {
  const started = db.select({ id: events.id }).from(events).where(liveUntil("<=", now));
  const gone = await db.delete(eventWaitingList).where(inArray(eventWaitingList.eventId, started)).returning({ id: eventWaitingList.id });
  return gone.length;
}

// ── The staff side ───────────────────────────────────────────────────────────

export type WaitingListEntry = {
  id: string;
  memberId: string;
  name: string;
  email: string;
  joinedAt: string;
  /** When they were told a place had come up; null for not yet. */
  emailedAt: string | null;
};

/** The list, oldest request first. Empty once the event has started. */
export async function listWaitingList(actor: Actor, eventId: string, now: Date = new Date()): Promise<WaitingListEntry[]> {
  if (!UUID_RE.test(eventId)) return [];
  await assertEventAccess(actor, eventId, "read");
  const rows = await db
    .select({
      id: eventWaitingList.id,
      memberId: eventWaitingList.memberId,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      email: members.email,
      joinedAt: eventWaitingList.createdAt,
      emailedAt: eventWaitingList.notifiedAt,
    })
    .from(eventWaitingList)
    .innerJoin(members, and(eq(members.id, eventWaitingList.memberId), isNull(members.deletedAt)))
    .innerJoin(events, and(eq(events.id, eventWaitingList.eventId), liveUntil(">", now)))
    .where(eq(eventWaitingList.eventId, eventId))
    .orderBy(asc(eventWaitingList.createdAt), asc(eventWaitingList.id));
  // "Emailed" is said only of one confirmed as sent.
  const unconfirmed = new Set(
    (await db.select({ ref: memberCommunications.externalRef }).from(memberCommunications).where(and(eq(memberCommunications.kind, "waiting-list-place"), eq(memberCommunications.body, WELCOME_UNCONFIRMED)))).map((c) => c.ref),
  );
  const list = rows.map((r) => ({
    id: r.id,
    memberId: r.memberId,
    name: nameOf(r),
    email: r.email,
    joinedAt: r.joinedAt.toISOString(),
    emailedAt: r.emailedAt && !unconfirmed.has(claimRef(r.id, r.emailedAt)) ? r.emailedAt.toISOString() : null,
  }));
  // A key reads the names and addresses under Name and email (`forKey`).
  return forKey(actor, list, { basic: ["name", "email"] });
}

/** Take one person off the list. Events (write). */
export async function removeFromWaitingList(actor: Actor, eventId: string, entryId: string): Promise<{ ok: boolean }> {
  if (!UUID_RE.test(eventId) || !UUID_RE.test(entryId)) return { ok: false };
  await assertEventAccess(actor, eventId, "write");
  const [gone] = await db
    .delete(eventWaitingList)
    .where(and(eq(eventWaitingList.id, entryId), eq(eventWaitingList.eventId, eventId)))
    .returning({ memberId: eventWaitingList.memberId });
  if (!gone) return { ok: false };
  const [person] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, gone.memberId)).limit(1);
  const [ev] = await db.select({ title: events.title }).from(events).where(eq(events.id, eventId)).limit(1);
  await recordAudit({
    actor,
    action: "event.waiting_list_removed",
    subjectId: gone.memberId,
    subjectLabel: person ? nameOf(person) : null,
    detail: { eventId, event: ev?.title ?? null },
  });
  return { ok: true };
}
