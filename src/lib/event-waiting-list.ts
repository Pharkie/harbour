// Whether THIS reader has a place to book, and so whether the waiting list is
// theirs (services/event-waiting-list.ts has the rest).
//
// 🛑 FULL IS "NO TYPE THIS READER MAY BOOK HAS ROOM", NOT "THE TOTAL IS
// REACHED". A ticket type can have its own "At most N places" (#748), so a
// member whose Member rate is at its limit has no place though the room has
// forty, and the panel shows them the list with no form under it. One rule,
// asked by the panel (which offers the list), the join (which refuses anybody
// it would not offer it to) and the email when a place comes back (which goes
// only to somebody who can now book one), so the three cannot disagree.
//
// Client-safe and pure: the booking panel is an island and must not import
// services.

import { isFull, typeBooked, typePlacesLeft, type EventPlaces } from "./event-capacity.js";
import { bookableBy, type PricedTier } from "./event-price.js";
import { londonDayKey } from "./format.js";

/**
 * - "open": at least one type this reader may book has a place.
 * - "full": there are types this reader may book, and none has a place. The
 *   waiting list is for this, and only this.
 * - "none": no type is theirs at all (a members' rate to a visitor, or every
 *   rate open to them was an early rate that has ended). A place coming back
 *   would not help, so there is no list to join.
 *
 * `typeBooked` is how many live places a type has taken; every caller reads it
 * by the type's id (`typeBooked` in lib/event-capacity.ts).
 */
export function placeFor<T extends PricedTier & { maxPlaces?: number | null }>(
  tiers: readonly T[],
  isMember: boolean,
  typeBooked: (t: T) => number,
  event: EventPlaces,
  today: string = londonDayKey(new Date()),
): "open" | "full" | "none" {
  const eligible = bookableBy(tiers, isMember, today);
  const theirs = tiers.filter(eligible);
  if (theirs.length === 0) return "none";
  return theirs.some((t) => typePlacesLeft(t, typeBooked(t), event) !== 0) ? "open" : "full";
}

/**
 * No place for THIS reader, as a listing says it: the room is full, or every
 * type they may book is at its own limit. The homepage card, the /events row,
 * the account card and the event page's facts row ask it, so what sends
 * somebody to the panel says what the panel will: `placeFor`'s "full" is the
 * panel's "Email me if a place comes up".
 *
 * `isFull` too, because a reader with no type of their own ("none": a visitor
 * at a members' event) is still told a full room is full.
 */
export function noPlaceFor<T extends PricedTier & { id?: string | null; maxPlaces?: number | null }>(
  e: EventPlaces & { tiers: readonly T[]; bookedByType: Readonly<Record<string, number>> },
  isMember: boolean,
  today: string = londonDayKey(new Date()),
): boolean {
  return isFull(e) || placeFor(e.tiers, isMember, (t) => typeBooked(e.bookedByType, t), e, today) === "full";
}
