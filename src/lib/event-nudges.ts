// What a public page may say to encourage a booking.
//
// The TREATMENT is booking.com's: a line or two, small and calm, beside the
// prices, the most compelling first. The TACTICS are not. Every line here is a
// fact read off the record and shown only while it is true: nothing invented,
// no "selling fast", no live viewers, no pop-up, no clock ticking down to a
// deadline that isn't one. The CMA has taken hotel booking sites to task for
// exactly those, and a learned society has more to lose than a hotel does.
//
// 🛑 ONE FUNCTION, EVERY SURFACE. The booking panel, the homepage card and the
// /events row all ask `eventNudges`, so they cannot disagree about an event,
// as lib/event-capacity.ts keeps them agreeing about a full one. The panel
// shows up to `MOST_NUDGES`; the card and the row, the first.
//
// 🛑 IT LIVES IN `lib/` because EventBooking.tsx is a client island. The facts
// it reads (who booked when, whether the last one filled) are counted by
// services/event-nudges.ts; this file only decides what they may say.

import { fewPlacesLeft, isFull, type EventPlaces } from "./event-capacity.js";
import type { PricedTier } from "./event-price.js";
import { earlyRateNudge } from "./event-sale-end.js";
import { londonDayKey } from "./format.js";

/** At least this many places booked in the last seven days before it is said. */
export const BOOKED_THIS_WEEK_FROM = 5;

/** The countdown starts this many weeks out. */
export const WEEKS_TO_GO_FROM = 8;

/** The most the booking panel shows at once. */
export const MOST_NUDGES = 2;

/**
 * Whether the previous event of this kind filled, and how to name it.
 *
 * "Of this kind" is the CATEGORY, because Harbour has no series: a conference's
 * is the conference before it, a webinar's the webinar before it.
 * `conference-last-year` is a conference whose predecessor was in the calendar
 * year before, the only case in which "last year's" is true.
 */
export type PreviousSoldOut = null | "conference-last-year" | "conference" | "other";

export type NudgeFacts = {
  places: EventPlaces;
  startsAt: Date;
  /** Places booked in the last seven days, cancelled ones excluded. */
  bookedThisWeek: number;
  previousSoldOut: PreviousSoldOut;
  /** The ticket types still open to a booking, each with its resolved last day
   *  on sale (`onSaleUntil`), for the early rate's line. A type at its own "At
   *  most N places" is left out by the caller: its rate is not one to chase. */
  tiers?: readonly (PricedTier & { label: string })[];
  /** Whether the reader holds a current membership: the early rate named is one
   *  THEY can book (`earlyRateNudge`). */
  isMember?: boolean;
};

/** Whole London calendar days from `now` to the event's day. */
function daysToGo(startsAt: Date, now: Date): number {
  const utc = (key: string) => {
    const [y, m, d] = key.split("-").map(Number);
    return Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1);
  };
  return Math.round((utc(londonDayKey(startsAt)) - utc(londonDayKey(now))) / 86_400_000);
}

/** "6 weeks to go", "1 week to go", "5 days to go", "Tomorrow", "Today"; null
 *  further out than `WEEKS_TO_GO_FROM` weeks, or once the day has gone. */
export function timeToGo(startsAt: Date, now: Date): string | null {
  const days = daysToGo(startsAt, now);
  if (days < 0 || days > WEEKS_TO_GO_FROM * 7) return null;
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days < 7) return `${days} days to go`;
  const weeks = Math.floor(days / 7);
  return weeks === 1 ? "1 week to go" : `${weeks} weeks to go`;
}

const PREVIOUS_LINE: Record<Exclude<PreviousSoldOut, null>, string> = {
  "conference-last-year": "Last year’s conference sold out",
  conference: "The last conference sold out",
  other: "The last one sold out",
};

/**
 * Every line that is true of this event now, most compelling first. Empty for a
 * full event (it says "No places available." instead) and for one already
 * started. Whether booking is open, or the reader may book, is the caller's to
 * add: the panel and the card each already know.
 *
 * The order, first to last:
 *  1. the early rate's closing day: "Early bird ends 1 October", the
 *     soonest-ending rate this reader can book (lib/event-sale-end.ts);
 *  2. places short: "Only 6 places left";
 *  3. booked in the last week: "14 booked this week";
 *  4. the previous one of these filled: "Last year’s conference sold out";
 *  5. the countdown: "6 weeks to go".
 */
export function eventNudges(f: NudgeFacts, now: Date = new Date()): string[] {
  if (isFull(f.places) || f.startsAt.getTime() <= now.getTime()) return [];
  const out: string[] = [];
  const early = f.tiers ? earlyRateNudge(f.tiers, f.isMember ?? false, londonDayKey(now)) : null;
  if (early) out.push(early);
  const few = fewPlacesLeft(f.places);
  if (few) out.push(few);
  if (f.bookedThisWeek >= BOOKED_THIS_WEEK_FROM) out.push(`${f.bookedThisWeek} booked this week`);
  if (f.previousSoldOut) out.push(PREVIOUS_LINE[f.previousSoldOut]);
  const soon = timeToGo(f.startsAt, now);
  if (soon) out.push(soon);
  return out;
}
