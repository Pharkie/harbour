import { asc, eq, isNull, ne, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { events, venues } from "../db/schema/index.js";
import { conferencesOnly } from "../lib/capabilities.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";
import { ServiceError, type Actor } from "./authz.js";
import { recordAudit } from "./audit.js";
import { assertEventsChange, assertEventsReach } from "./event-access.js";

// The managed venue list (a small, reusable set in practice). Events reference
// a venue when in-person/hybrid; "Online" is a format, not a venue.
//
// 🛑 VENUES ARE SHARED ACROSS EVENTS, SO A CONFERENCE ORGANISER'S REACH HERE IS
// WHAT CANNOT TOUCH ANOTHER EVENT. They may pick any venue (choosing one changes
// no other event) and add one (a new venue is used by nothing). They may edit or
// delete a venue only while no event outside Conference uses it: editing moves
// that event's address, and deleting drops its venue. `editable` on each row is
// that answer for the actor asking, so the admin hides what the service refuses.

export type Venue = { id: string; name: string; address: string | null; city: string | null; postcode: string | null; mapsUrl: string | null; editable: boolean };

const columns = { id: venues.id, name: venues.name, address: venues.address, city: venues.city, postcode: venues.postcode, mapsUrl: venues.mapsUrl };

/** The venues an event outside Conference uses. */
async function venuesOnOtherEvents(): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ venueId: events.venueId })
    .from(events)
    .where(or(isNull(events.category), ne(events.category, CONFERENCE_CATEGORY)));
  return new Set(rows.map((r) => r.venueId).filter((id): id is string => id !== null));
}

/** Refuse a Conference organiser a venue another kind of event uses. */
async function assertVenueEditable(actor: Actor, id: string): Promise<void> {
  assertEventsChange(actor);
  if (conferencesOnly(actor) && (await venuesOnOtherEvents()).has(id)) throw new ServiceError("forbidden", "Another event uses this venue.");
}

export async function listVenuesForAdmin(actor: Actor): Promise<Venue[]> {
  assertEventsReach(actor);
  const rows = await db.select(columns).from(venues).where(eq(venues.active, true)).orderBy(asc(venues.name));
  const taken = conferencesOnly(actor) ? await venuesOnOtherEvents() : new Set<string>();
  return rows.map((v) => ({ ...v, editable: !taken.has(v.id) }));
}

/** A map link is put in front of every visitor to the event page: http(s)
 *  only, as an event's own links and its recordings are. A `javascript:`
 *  address is refused rather than stored. */
function cleanMapsUrl(raw: string | null | undefined): string | null {
  const url = raw?.trim() || null;
  if (url && !/^https?:\/\//i.test(url)) throw new ServiceError("invalid", "A map link must start with http:// or https://");
  return url;
}

// 🛑 CHANGING A VENUE IS CHANGING EVENTS (`assertEventsChange`): its map link
// and address are on every event page at it, so Events at View, which only
// lists them, changes none.
export async function createVenue(actor: Actor, input: { name: string; address?: string; city?: string; postcode?: string; mapsUrl?: string }): Promise<Venue> {
  assertEventsChange(actor);
  const name = input.name.trim();
  if (!name) throw new ServiceError("invalid", "Venue name is required");
  const [row] = await db
    .insert(venues)
    .values({ name, address: input.address?.trim() || null, city: input.city?.trim() || null, postcode: input.postcode?.trim() || null, mapsUrl: cleanMapsUrl(input.mapsUrl) })
    .returning(columns);
  // A key's new venue is on the trail: its address shows on every event at it.
  // A person's stays off it, as their drafts do.
  if (actor?.viaKey) await recordAudit({ actor, action: "event.venue_created", subjectLabel: row!.name, detail: { venueId: row!.id } });
  return { ...row!, editable: true };
}

export async function updateVenue(
  actor: Actor,
  id: string,
  input: { name?: string; address?: string | null; city?: string | null; postcode?: string | null; mapsUrl?: string | null },
): Promise<Venue> {
  await assertVenueEditable(actor, id);
  const patch: { name?: string; address?: string | null; city?: string | null; postcode?: string | null; mapsUrl?: string | null } = {};
  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw new ServiceError("invalid", "Venue name is required");
    patch.name = name;
  }
  if (input.address !== undefined) patch.address = input.address?.trim() || null;
  if (input.city !== undefined) patch.city = input.city?.trim() || null;
  if (input.postcode !== undefined) patch.postcode = input.postcode?.trim() || null;
  if (input.mapsUrl !== undefined) patch.mapsUrl = cleanMapsUrl(input.mapsUrl);
  const [row] = await db.update(venues).set(patch).where(eq(venues.id, id)).returning(columns);
  if (!row) throw new ServiceError("not_found", "Venue not found");
  return { ...row, editable: true };
}

/** Remove a venue from the list. Events referencing it keep their display
 *  label (denormalised) — the FK just goes null. */
export async function deleteVenue(actor: Actor, id: string): Promise<void> {
  await assertVenueEditable(actor, id);
  await db.delete(venues).where(eq(venues.id, id));
}
