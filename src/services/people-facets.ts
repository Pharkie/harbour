import { and, desc, eq, inArray, isNotNull, lte, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { accreditationSubmissions, committeeAppointments, committeePositions, contributions, eventPeople, eventProposals, events, eventTickets, giftAidDeclarations, members } from "../db/schema/index.js";
import { ServiceError, type Actor } from "./authz.js";
import { ticketAttended } from "../lib/event-attendance.js";
import { attendedKindsOf, type AttendedKind } from "../lib/people-filter.js";
import { listFieldVisible } from "../lib/people-list.js";
import { RENEWAL_IN_STATUSES, submittableRegistrationYear, UKCP_ROUNDS } from "../lib/registration-cycle.js";
import { subscribedToCategory } from "./email-prefs.js";
import { SOURCE_UNPROVEN_JOIN } from "../lib/email-prefs.js";
import { zoomConnectedCol } from "./event-attendance-sql.js";

// What KIND of person somebody is, derived from their real records rather than
// from hand-set labels, which nobody keeps true.
//
// Each fact is read from the table that already holds it:
//   Spoke at       a speaker on the event's people list (`event_people`: a
//                  member picked from People or a guest speaker with an email),
//                  or the author of an accepted proposal for it (`event_proposals`)
//   Donated        a settled donation (`contributions`), by calendar year (read
//                  in London time, which at New Year is UTC anyway); a Gift Aid
//                  declaration names the donor when the payment itself does not
//   On the committee  an appointment on an active committee post. Terms are not
//                  read, for the reason `isOnExco` gives in services/committee.ts
//   Newsletter subscriber  the consent record NOW: the marketing switch on AND
//                  not opted out of the Newsletter category, which is exactly the
//                  gate a Newsletter send applies (`subscribedToCategory`)
//   Attended       a place they attended (`event_tickets`), by the kind of event
//   UKCP status    the record's switch, and whether the renewal for the year
//                  just finished in the person's own round is in
//                  (`accreditation_submissions`)
//
// The per-person facts ride on the People payload (services/members-list.ts,
// `queryPeople`), so the list, its counts, a saved view and a campaign audience
// all read the same answer through lib/people-filter.ts.
//
// 🛑 NO AUTHORISATION on the per-person reads: `queryPeople` is also how a
// campaign audience resolves with no actor at all. The one exported read a route
// calls, `listSpokeAtEvents`, asserts that the actor's list carries the facet.

/** Holds an appointment on an active committee post now. A column expression
 *  for the People query, so it costs no extra round trip. The subquery is its
 *  own `sql` so its columns keep their table names in any select
 *  (`heldRoles`, services/staff-roles.ts). */
export function onCommitteeSql() {
  return sql<boolean>`exists (${sql`select 1 from ${committeeAppointments} inner join ${committeePositions} on ${committeePositions.id} = ${committeeAppointments.positionId} where ${committeeAppointments.memberId} = ${members.id} and ${committeePositions.active}`})`;
}

/** The marketing switch as consent: on, and not a tick from a join that was
 *  never paid or confirmed. */
export function marketingOnSql() {
  return sql<boolean>`(${members.marketingOptIn} and ${members.marketingOptInSource} is distinct from ${SOURCE_UNPROVEN_JOIN})`;
}

/** Consenting to the newsletter now: the marketing switch AND the category. */
export function newsletterSql() {
  return sql<boolean>`(${marketingOnSql()} and ${subscribedToCategory("newsletter")})`;
}

/** The events each person spoke at, by event id. One query for everybody: the
 *  speaker links and the accepted proposals are small tables, and asking per
 *  row would be a facet nobody could count. */
export async function spokeAtByPerson(): Promise<Map<string, string[]>> {
  const [linked, accepted] = await Promise.all([
    db.select({ memberId: eventPeople.memberId, eventId: eventPeople.eventId }).from(eventPeople).where(eq(eventPeople.role, "speaker")),
    db
      .select({ memberId: eventProposals.memberId, eventId: eventProposals.eventId })
      .from(eventProposals)
      .where(and(eq(eventProposals.decision, "accepted"), isNotNull(eventProposals.memberId))),
  ]);
  const out = new Map<string, string[]>();
  for (const r of [...linked, ...accepted]) {
    if (!r.memberId) continue;
    const held = out.get(r.memberId);
    if (!held) out.set(r.memberId, [r.eventId]);
    else if (!held.includes(r.eventId)) held.push(r.eventId);
  }
  return out;
}

/** The years each person gave in, newest first. A refunded or failed payment is
 *  not a donation. */
export async function donatedYearsByPerson(): Promise<Map<string, string[]>> {
  const donor = sql<string | null>`coalesce(${contributions.memberId}, ${giftAidDeclarations.memberId})`;
  const year = sql<string>`extract(year from ${contributions.createdAt} at time zone 'Europe/London')::int::text`;
  const rows = await db
    .selectDistinct({ memberId: donor, year })
    .from(contributions)
    .leftJoin(giftAidDeclarations, eq(giftAidDeclarations.contributionId, contributions.id))
    .where(and(eq(contributions.type, "donation"), eq(contributions.status, "succeeded"), sql`${donor} is not null`));
  const out = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.memberId) continue;
    out.set(r.memberId, [...(out.get(r.memberId) ?? []), r.year]);
  }
  for (const years of out.values()) years.sort((a, b) => b.localeCompare(a));
  return out;
}

/**
 * The latest event of each kind each person attended, by its start: what the
 * Attended facet reads. A place counts by `ticketAttended`, the rule the
 * register and the certificates use, on an event that has started. The person
 * is the one in the place (`event_tickets.member_id`), never the booker.
 */
export async function lastAttendedByPerson(now: Date = new Date()): Promise<Map<string, Partial<Record<AttendedKind, string>>>> {
  const rows = await db
    .select({
      memberId: eventTickets.memberId,
      attended: eventTickets.attended,
      attendedAt: eventTickets.attendedAt,
      cancelledAt: eventTickets.cancelledAt,
      category: events.category,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      zoomConnected: zoomConnectedCol(),
    })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .where(and(isNotNull(eventTickets.memberId), lte(events.startsAt, now)));
  const out = new Map<string, Partial<Record<AttendedKind, string>>>();
  for (const r of rows) {
    if (!r.memberId || !ticketAttended(r, r, now)) continue;
    const at = r.startsAt.toISOString();
    const held = out.get(r.memberId) ?? {};
    for (const kind of attendedKindsOf(r.category)) if (!held[kind] || held[kind]! < at) held[kind] = at;
    out.set(r.memberId, held);
  }
  return out;
}

/** Who has a renewal IN for the year just finished in their own round (to
 *  31 May in the June round, to 30 September in the October round): the UKCP
 *  status facet's Renewal outstanding is a registered person not in this set,
 *  which is also who the registration reminder writes to
 *  (services/renewal-reminders.ts). */
export async function ukcpRenewedIds(now: Date = new Date()): Promise<Set<string>> {
  const finishedInOwnRound = or(...UKCP_ROUNDS.map((round) => and(eq(members.ukcpRound, round), eq(accreditationSubmissions.year, submittableRegistrationYear(round, now)))));
  const rows = await db
    .select({ memberId: accreditationSubmissions.memberId })
    .from(accreditationSubmissions)
    .innerJoin(members, eq(members.id, accreditationSubmissions.memberId))
    .where(and(finishedInOwnRound, inArray(accreditationSubmissions.status, [...RENEWAL_IN_STATUSES])));
  return new Set(rows.map((r) => r.memberId));
}

export type SpokeAtEvent = { id: string; title: string; startsAt: string };

/**
 * The events the Spoke at facet can offer: every event somebody on the list
 * spoke at, newest first. The vocabulary travels with the People payload for
 * the reason the tiers do (src/pages/api/members.ts): the rail needs a title for
 * each id, and a second round trip would paint it late.
 */
export async function listSpokeAtEvents(actor: Actor): Promise<SpokeAtEvent[]> {
  // The facet's own field, not the section: a list scoped to an audience's
  // parts (the Emails admin) carries no Spoke at, so it gets no vocabulary for
  // one (lib/people-list.ts).
  if (!actor || !listFieldVisible(actor, "spokeAt")) throw new ServiceError("forbidden", "You don't have access to this area");
  const spoke = sql`(
    exists (select 1 from ${eventPeople} where ${eventPeople.eventId} = ${events.id} and ${eventPeople.role} = 'speaker')
    or exists (select 1 from ${eventProposals} where ${eventProposals.eventId} = ${events.id} and ${eventProposals.decision} = 'accepted' and ${eventProposals.memberId} is not null)
  )`;
  const rows = await db.select({ id: events.id, title: events.title, startsAt: events.startsAt }).from(events).where(spoke).orderBy(desc(events.startsAt));
  return rows.map((r) => ({ id: r.id, title: r.title, startsAt: r.startsAt.toISOString() }));
}
