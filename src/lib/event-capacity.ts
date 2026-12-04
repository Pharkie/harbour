// Whether an event has a place left — one answer, for every surface that offers
// a booking.
//
// 🛑 ONE FUNCTION, EVERY SURFACE. The homepage card, the /events row and the
// booking panel are full at the same moment because they all ask this, and the
// booked count travels with `EventSummary` so a card can tell a full room from
// an empty one. A surface deciding on `capacity` alone offers a booking that
// the event's own page refuses.
//
// 🛑 IT LIVES IN `lib/`, not in the events service, because EventBooking.tsx is
// a client island and must not import `src/services/**` — the standing rule
// written out over event-price.ts and event-tiers.ts.

/**
 * What deciding this needs, and no more — `EventSummary`, `EventDetail` and the
 * booking panel's own props all satisfy it.
 *
 * 🛑 `booked` IS LIVE TICKETS ONLY. A cancelled booking holds no seat — that is
 * the point of cancelling one — so every count feeding this excludes
 * `cancelled_at is not null`, the same rule `ticketCountFor` enforces before it
 * lets a booking through. Count the cancellations in and an event that sold out
 * once stays full for ever, with places going spare.
 */
export type EventPlaces = { capacity: number | null; booked: number };

/**
 * Places still to be had, or null when the event has no limit.
 *
 * 🛑 A CAPACITY OF NULL IS UNLIMITED, NOT ZERO. A reading group in somebody's
 * front room has no ticket count, and no single number can say both "no limit"
 * and "no places" — which is the distinction every caller here has to draw, so
 * it is drawn once, in the type.
 *
 * Clamped at zero because an event can be over-booked: lower a cap after people
 * have booked and the arithmetic gives minus three, which is not a number any
 * page should be handed.
 */
export const placesLeft = (e: EventPlaces): number | null => (e.capacity == null ? null : Math.max(0, e.capacity - e.booked));

/** "100 places · 12 left", or "Unlimited": the staff screens' one line. */
export const placesLine = (e: EventPlaces): string => {
  const left = placesLeft(e);
  return left == null ? "Unlimited" : `${e.capacity} places · ${left} left`;
};

/** No places left. An uncapped event is never full, however many have booked —
 *  and an over-booked one is, which is why this asks `placesLeft` rather than
 *  comparing the two numbers again. */
export const isFull = (e: EventPlaces): boolean => placesLeft(e) === 0;

/**
 * Places left on ONE ticket type: the fewer of what its own "At most N places"
 * leaves and what the event leaves. Null only when neither is limited.
 *
 * 🛑 BOTH, BECAUSE THE LIMITS ARE NOT A SPLIT. A type's limit is a ceiling
 * drawn from the event's total, and the limits need not add up to it —
 * Students 33, Members 65, Non-members 2 on a room of 100 — so a type with 18
 * of its own left has none once the room is full. `bookEvent` refuses on the
 * same two numbers, in the same order.
 */
export function typePlacesLeft(type: { maxPlaces?: number | null }, typeBooked: number, event: EventPlaces): number | null {
  const own = type.maxPlaces == null ? null : Math.max(0, type.maxPlaces - typeBooked);
  const all = placesLeft(event);
  if (own == null) return all;
  return all == null ? own : Math.min(own, all);
}

/**
 * Places ONE type has taken, out of a per-type count (`bookedByTypeFor`).
 *
 * 🛑 KEYED BY THE TYPE'S ID, NOT ITS LABEL. Keyed by label, renaming "Early
 * bird" to "Early rate" would read as a type nobody had booked, with every one
 * of its places free again. A type with no id is one the editor has just
 * added: nobody can have booked it.
 */
export const typeBooked = (bookedByType: Readonly<Record<string, number>>, type: { id?: string | null }): number => (type.id ? (bookedByType[type.id] ?? 0) : 0);

/**
 * The first type whose limit is above the event's total, or null. The one
 * validation on a limit: the limits need NOT add up to the total, and an
 * uncapped event takes any limit.
 */
export function limitAboveTotal<T extends { maxPlaces?: number | null }>(types: readonly T[], capacity: number | null): T | null {
  if (capacity == null) return null;
  return types.find((t) => t.maxPlaces != null && t.maxPlaces > capacity) ?? null;
}

/**
 * At or under this many places left, a public page counts them. One number for
 * every event and every surface; no per-event setting.
 */
export const FEW_PLACES_LEFT = 10;

/**
 * The line a PUBLIC page may print about places left: "Only 6 places left", or
 * null, which means print nothing.
 *
 * 🛑 THE PUBLIC SEES A COUNT ONLY ONCE PLACES ARE SHORT. "34 of 150 left"
 * tells everyone how an event is selling, which is the organiser's business
 * and not a reason to book. So: more than `FEW_PLACES_LEFT` left, no count;
 * that many or fewer, this line; none, null here because "No places
 * available." is its own sentence, said by each surface; uncapped, null. Staff
 * screens keep the full numbers and never ask this.
 */
export function fewPlacesLeft(e: EventPlaces): string | null {
  const n = placesLeft(e);
  if (n == null || n === 0 || n > FEW_PLACES_LEFT) return null;
  return n === 1 ? "Only 1 place left" : `Only ${n} places left`;
}

/**
 * The places to hand the public booking panel, in place of the real two numbers.
 *
 * 🛑 AN ISLAND'S PROPS ARE PRINTED INTO THE PAGE. Astro serialises them into the
 * HTML to hydrate the component, so passing `capacity: 150, booked: 116` puts
 * the count the page withholds into its source, one "view source" away.
 * The panel needs only what the places decide for it, so it gets numbers that
 * decide the same things and say no more:
 *
 *  - uncapped: unchanged, there is nothing to count;
 *  - short or none left: just the places left, which the panel prints anyway;
 *  - plenty: one more than "few", which says nothing but that.
 */
export function placesForPublicPanel(e: EventPlaces): EventPlaces {
  const left = placesLeft(e);
  if (left == null) return e;
  if (left <= FEW_PLACES_LEFT) return { capacity: left, booked: 0 };
  return { capacity: FEW_PLACES_LEFT + 1, booked: 0 };
}

/**
 * A ticket type's "At most N places" to hand the public booking panel, in place
 * of the real limit and the count against it: `placesForPublicPanel`, per type.
 *
 * 🛑 THE SAME REASON: AN ISLAND'S PROPS ARE PRINTED INTO THE PAGE. The panel
 * greys a type at its limit and stops the Places counter at the type's room;
 * handed the real limit and each type's booked count, "view source" would read
 * "Society Students: 15 of 33". It gets a stand-in limit with nothing booked
 * against it, which decides the same things: none left stays 0; ten or fewer,
 * the real figure, which the page may say anyway; plenty, one more than "few".
 * Null stays null.
 */
export function typeLimitForPublicPanel(maxPlaces: number | null | undefined, typeBooked: number): number | null {
  if (maxPlaces == null) return null;
  const own = Math.max(0, maxPlaces - typeBooked);
  if (own <= FEW_PLACES_LEFT) return own;
  return FEW_PLACES_LEFT + 1;
}
