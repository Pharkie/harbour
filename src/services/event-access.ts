import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventRecordings, eventReminders, events, eventTickets } from "../db/schema/index.js";
import { conferencesOnly, roleCan, roleCanEvent, roleReaches, type Level } from "../lib/capabilities.js";
import { UUID_RE } from "../lib/ids.js";
import { keyGrantRefusal, sectionRefusal, ServiceError, type Actor } from "./authz.js";

// THE EVENTS GATE, PER EVENT. The Conference organiser (lib/capabilities.ts,
// the `conferences` capability) holds Events only where the event's category
// is Conference, so the question "may this actor act on this event?" needs the
// event, and `assertSection(actor, "events", …)` cannot answer it.
//
// 🛑 THE ORGANISER IS REFUSED BY `assertSection` ON PURPOSE. `roleCan` answers
// no for a scoped capability, so an Events action that still asks the section
// refuses them rather than leaking every event. An action is opened to them by
// moving it onto one of the gates below, never by widening `roleCan`.
//
// Events admins and superadmins take the first branch of every gate and never
// touch the database here: the lookup is the organiser's cost alone.

/** Refused: signed in, "no access"; a key is told the permission it lacks (services/authz.ts). */
const refused = (actor: Actor, level: Level) => sectionRefusal(actor, "events", level);

/** A key whose owner is a Conference organiser: the role may reach a
 *  conference, so the record decides whose limit it is. */
const ownerScoped = (actor: Actor): boolean => Boolean(actor?.viaKey) && conferencesOnly({ ...actor!, viaKey: undefined });

/** Refused on this event: where the owner's role would pass, the key's own
 *  grant is the limit, and the key is told so. Edit, at any level: the
 *  organiser's scope is an Edit grant, and lowered to View it reaches nothing. */
export function eventRefusal(actor: Actor, category: string | null | undefined, level: Level): ServiceError {
  if (actor?.viaKey && roleCanEvent({ ...actor, viaKey: undefined }, category, level)) return keyGrantRefusal(actor, "events", "write");
  return refused(actor, level);
}

/** The events list and the section's shared lookups (venues, pictures,
 *  categories, form defaults): anyone who reaches any part of Events. What they
 *  are then SHOWN is the caller's job; `listEventsForAdmin` filters. */
export function assertEventsReach(actor: Actor): void {
  if (!actor || !roleReaches(actor, "events")) throw sectionRefusal(actor, "events", "read");
}

/** Changing Events' shared parts (making an event, the venues, adding or
 *  describing a picture, an Events form): Events at Edit, or the Conference
 *  organiser's own scope, whose per-record limits the caller asks. Reaching
 *  Events at View lists them; it never changes one. */
export function assertEventsChange(actor: Actor): void {
  if (!actor || !(roleCan(actor, "events", "write") || conferencesOnly(actor))) throw sectionRefusal(actor, "events", "write");
}

/** The category of an event, or undefined when there is no such event. */
async function categoryOf(eventId: string): Promise<string | null | undefined> {
  if (!UUID_RE.test(eventId)) return undefined;
  const [row] = await db.select({ category: events.category }).from(events).where(eq(events.id, eventId)).limit(1);
  return row ? row.category : undefined;
}

/**
 * May `actor` act on this event at `level`? Throws `forbidden` if not.
 * `level` has no default, as `assertSection`'s has none: an action that
 * changes anything says "write".
 *
 * For a Conference organiser a missing event is `not_found`, so an id that
 * names nothing is answered the way an Events admin's would be, and one that
 * names another kind of event is refused.
 */
export async function assertEventAccess(actor: Actor, eventId: string, level: Level): Promise<void> {
  if (actor && roleCan(actor, "events", level)) return;
  if (!actor || !(conferencesOnly(actor) || ownerScoped(actor))) throw refused(actor, level);
  const category = await categoryOf(eventId);
  if (category === undefined) throw new ServiceError("not_found", "No such event.");
  if (!roleCanEvent(actor, category, level)) throw eventRefusal(actor, category, level);
}

/** The event a row of one of its child tables belongs to, then the gate on it. */
async function assertChildAccess(actor: Actor, lookup: () => Promise<string | undefined>, level: Level): Promise<void> {
  if (actor && roleCan(actor, "events", level)) return;
  if (!actor || !(conferencesOnly(actor) || ownerScoped(actor))) throw refused(actor, level);
  const eventId = await lookup();
  if (!eventId) throw new ServiceError("not_found", "Not found.");
  await assertEventAccess(actor, eventId, level);
}

/** A booking (event ticket). */
export async function assertTicketAccess(actor: Actor, ticketId: string, level: Level): Promise<void> {
  await assertChildAccess(
    actor,
    async () => {
      if (!UUID_RE.test(ticketId)) return undefined;
      const [t] = await db.select({ eventId: eventTickets.eventId }).from(eventTickets).where(eq(eventTickets.id, ticketId)).limit(1);
      return t?.eventId;
    },
    level,
  );
}

/** A scheduled reminder. */
export async function assertReminderAccess(actor: Actor, reminderId: string, level: Level): Promise<void> {
  await assertChildAccess(
    actor,
    async () => {
      if (!UUID_RE.test(reminderId)) return undefined;
      const [r] = await db.select({ eventId: eventReminders.eventId }).from(eventReminders).where(eq(eventReminders.id, reminderId)).limit(1);
      return r?.eventId;
    },
    level,
  );
}

/** A recording. */
export async function assertRecordingAccess(actor: Actor, recordingId: string, level: Level): Promise<void> {
  await assertChildAccess(
    actor,
    async () => {
      if (!UUID_RE.test(recordingId)) return undefined;
      const [r] = await db.select({ eventId: eventRecordings.eventId }).from(eventRecordings).where(eq(eventRecordings.id, recordingId)).limit(1);
      return r?.eventId;
    },
    level,
  );
}
