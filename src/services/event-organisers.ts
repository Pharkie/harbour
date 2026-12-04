import { and, asc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventOrganisers, eventPeople, members } from "../db/schema/index.js";
import { UUID_RE } from "../lib/ids.js";
import { resolvePeople, type PersonHit } from "./people-lookup.js";

// An event's Hosts list: everyone who hosts it. An enquiry from the event page
// reaches all of them, and each is sent the event's briefings, notes and the
// feedback report. The list is the people on the event marked `is_host`
// (`event_people`), shown on the event page. A host can also be a speaker on the
// same event (role 'speaker', or a guest speaker's billing row): one row, both
// roles. A host who does not speak has role 'host'.
//
// 🛑 THIS IS THE ONLY WRITER of `event_people.is_host` and of
// `event_organisers`, which is written alongside until a later release drops it
// (migration 20261118T222800: the previous version still reads it).
//
// 🛑 THIS FILE DOES NOT IMPORT services/events.ts. It is imported BY it, as
// event-people.ts is, so the arrow only ever points one way.

/** A host, whatever else they are on the event. A row with role 'host' always
 *  is one (the previous version's Host mark writes no `is_host`). */
export const isEventHost = or(eq(eventPeople.isHost, true), eq(eventPeople.role, "host"))!;
const isHost = isEventHost;

/** Not a policy limit, a runaway one. */
const MAX_PER_EVENT = 20;

/** The organisers, in order, as the people picker holds a person (the same
 *  `resolvePeople` the rest of the admin reads names through). Live records
 *  only: an erased one has gone with the cascade, and a merged one was
 *  re-pointed onto the survivor. */
export async function eventOrganisersForEditor(eventId: string): Promise<PersonHit[]> {
  if (!UUID_RE.test(eventId)) return [];
  const ids = await organiserIds(eventId);
  const byId = new Map((await resolvePeople(ids)).map((p) => [p.id, p]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/** The organisers' addresses, in order — who an enquiry, a reminder or a note
 *  reaches. */
export async function eventOrganiserRecipients(eventId: string): Promise<{ id: string; email: string; firstName: string; lastName: string }[]> {
  if (!UUID_RE.test(eventId)) return [];
  return db
    .select({ id: members.id, email: members.email, firstName: members.firstName, lastName: members.lastName })
    .from(eventPeople)
    .innerJoin(members, and(eq(members.id, eventPeople.memberId), isNull(members.deletedAt)))
    .where(and(eq(eventPeople.eventId, eventId), isHost))
    .orderBy(asc(eventPeople.hostPosition), asc(eventPeople.position));
}

/**
 * Shape whatever arrived over the wire into member ids worth storing: real
 * uuids, first mention wins on a repeat, capped. Takes a person as the editor
 * read it (`{ id, name, … }`, so the list round-trips), `{ memberId }` (the
 * shape `people` travels in) or a bare id.
 */
export function cleanEventOrganisers(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const raw of input) {
    const id = typeof raw === "string" ? raw : raw && typeof raw === "object" ? ((raw as { memberId?: unknown }).memberId ?? (raw as { id?: unknown }).id) : undefined;
    if (typeof id !== "string" || !UUID_RE.test(id) || out.includes(id)) continue;
    out.push(id);
    if (out.length >= MAX_PER_EVENT) break;
  }
  return out;
}

/** The ids alone, in order. */
async function organiserIds(eventId: string): Promise<string[]> {
  const rows = await db.select({ id: eventPeople.memberId }).from(eventPeople).where(and(eq(eventPeople.eventId, eventId), isHost)).orderBy(asc(eventPeople.hostPosition), asc(eventPeople.position));
  return rows.map((r) => r.id);
}

/**
 * Replace an event's organisers with this list, in this order.
 *
 * 🛑 REPLACE, NOT MERGE, like `setEventPeople`: the editor sends the whole
 * list, so a removal is an absence. The delete and the insert are one
 * transaction, or a failed save leaves the event with no organisers.
 *
 * An id that is not a live member is dropped rather than refused, as
 * `setEventPeople` does: somebody archived in another tab should not lose the
 * whole event's save.
 *
 * Authorisation is the caller's (`updateEvent`, which asserts access first).
 */
export async function setEventOrganisers(eventId: string, wanted: string[]): Promise<void> {
  if (!UUID_RE.test(eventId)) return;
  const ids = cleanEventOrganisers(wanted);
  const live =
    ids.length > 0
      ? new Set((await db.select({ id: members.id }).from(members).where(and(inArray(members.id, ids), isNull(members.deletedAt)))).map((r) => r.id))
      : new Set<string>();
  const keep = ids.filter((id) => live.has(id));
  await db.transaction(async (tx) => {
    // Taken off the list: a host who does not speak goes; one who speaks stays
    // a speaker. Rows are kept, not re-made, so what a host told us through
    // their dietary link survives the save.
    const gone = keep.length > 0 ? and(eq(eventPeople.eventId, eventId), isHost, notInArray(eventPeople.memberId, keep)) : and(eq(eventPeople.eventId, eventId), isHost);
    await tx.delete(eventPeople).where(and(gone, eq(eventPeople.role, "host"), isNull(eventPeople.name)));
    await tx.update(eventPeople).set({ isHost: false, hostPosition: 0 }).where(gone);
    // On the list: a person already on the event (a speaker, or a guest speaker
    // with their own billing) keeps that row and hosts as well.
    if (keep.length > 0)
      await tx
        .insert(eventPeople)
        .values(keep.map((memberId, i) => ({ eventId, memberId, role: "host" as const, position: 100 + i, isHost: true, hostPosition: i })))
        .onConflictDoUpdate({
          target: [eventPeople.eventId, eventPeople.memberId],
          set: { isHost: true, hostPosition: sql`excluded.host_position` },
        });
    // Kept in step for the previous app version (see the top of the file).
    await tx.delete(eventOrganisers).where(eq(eventOrganisers.eventId, eventId));
    if (keep.length > 0) await tx.insert(eventOrganisers).values(keep.map((memberId, position) => ({ eventId, memberId, position })));
  });
}
