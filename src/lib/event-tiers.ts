// A ticket tier's shape and rules, and the tiers a NEW event starts with.
//
// 🛑 IT LIVES IN `lib/`, NOT IN THE SERVICE, for the reason written out over
// `event-money.ts`: `src/admin/**` is the client bundle and must not import
// `src/services/**`. The events service and the admin island both import this
// file, so neither hand-copies the other.

import { shiftDayKey } from "./format.js";

/** One tier, exactly as an event stores it. `TicketTier` in services/events.ts
 *  and src/admin/data.ts is this type under another name, and the defaults
 *  below are of it too, because a default IS a tier, not a lesser shape. */
export type EventTicketTier = {
  /** The type's row id. What a ticket is counted by (`event_tickets.ticket_type_id`),
   *  so a renamed type keeps its bookings. Filled by the server on every read and
   *  sent back by the editor, which is how a save keeps it (`updateEvent`).
   *  Absent on a type the editor has just added, and on the defaults a new
   *  event opens with. */
  id?: string;
  label: string;
  pricePennies: number;
  audience: "public" | "members";
  /** The Note column — free text qualifying who the tier is for. NOT an access
   *  rule: nothing enforces it, and that is the point (see STUDENT below). */
  eligibility: string | null;
  /** A restricted public rate (student, unwaged, bursary) — see migration 0130. */
  concession: boolean;
  /** On a members' type: only a member on a training tier may book it
   *  (lib/ticket-audience.ts). Optional, absent = false, because the defaults
   *  a new event opens with carry none. */
  studentMembersOnly?: boolean;
  /** "At most N places" of the event's total; null or absent = no limit beyond
   *  the total. Optional because the defaults a new event opens with carry
   *  none. */
  maxPlaces?: number | null;
  /** When the type stops being sold: a fixed last day ("2026-10-01") OR a
   *  number of weeks before the event, never both; neither = on sale while the
   *  event takes bookings. Optional because the defaults a new event opens
   *  with carry none. */
  saleEndsOn?: string | null;
  saleEndsWeeksBefore?: number | null;
  /** The last day it is on sale, RESOLVED from the two above against the
   *  event's date (`saleLastDay`). Filled by the server on every read and
   *  ignored on a save: it is a fact about the event's date, not a setting. */
  onSaleUntil?: string | null;
};

/**
 * Which of an event's existing type rows each tier in a save keeps, by position
 * in the save; null means a new row.
 *
 * 🛑 A TYPE'S ID HAS TO OUTLIVE A SAVE, because tickets are counted by it
 * (`event_tickets.ticket_type_id`), and a type re-created under a new id reads
 * as nobody having booked it. So a save updates the rows it keeps, inserts the
 * new ones and deletes only the ones it no longer sends:
 *
 * 1. BY ID first. The editor sends back the id each type was read with, which is
 *    what lets a rename keep its bookings.
 * 2. Then BY LABEL, for a tier sent without an id it could claim: the first
 *    unclaimed row with that label. An API caller may send no ids, and a save
 *    of an unchanged form must not re-create every type under it.
 *
 * Each row is kept at most once, and an id that is not one of this event's rows
 * (a copy of another event's type) claims nothing.
 */
export function keptTypeIds(existing: readonly { id: string; label: string }[], next: readonly { id?: string | null; label: string }[]): (string | null)[] {
  const unclaimed = new Set(existing.map((e) => e.id));
  const kept = next.map((t) => (t.id && unclaimed.delete(t.id) ? t.id : null));
  return kept.map((id, i) => {
    if (id) return id;
    const byLabel = existing.find((e) => unclaimed.has(e.id) && e.label === next[i]!.label);
    if (!byLabel) return null;
    unclaimed.delete(byLabel.id);
    return byLabel.id;
  });
}

/** A typed limit, or null for none. Blank, negative-free, whole: the box takes
 *  a number of places and nothing else (no percentages). */
export function normaliseMaxPlaces(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

// ── When a type stops being sold ─────────────────────────────────────────────
//
// An early rate: "Early bird" until a day, then the standard rate, which has no
// end. Any number of an event's types may have one; each is set as a day or as
// "N weeks before the event". Resolved HERE, once, for the booking service, the
// public panel, the homepage card and the admin alike.
//
// 🛑 THE LAST DAY COUNTS, AND THE DAY IS LONDON'S. A type on sale until
// 1 October closes at midnight UK time at the end of 1 October, whatever the
// clocks are doing: the question is asked of calendar days (`londonDayKey`),
// never of an instant minus 24 hours. Same rule as the call for proposals'
// closing day (lib/conference-proposals.ts `callState`).
//
// 🛑 "N WEEKS BEFORE" COUNTS BACK FROM THE EVENT'S DAY, NOT ITS START TIME.
// Four weeks before a Saturday conference is the Saturday four weeks earlier,
// on sale until that day ends: the date the public is shown. Counting back 28
// days from 10:00 on the day would close it at 10:00 on a day the page says it
// is still on sale.

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
/** "2026-10-01", and a real day: `2026-02-30` is refused rather than rolled on. */
export const isDayKey = (v: unknown): v is string => typeof v === "string" && DAY_KEY.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

/** The ceiling on "N weeks before": a year. Past that it is a date. */
export const MAX_SALE_WEEKS_BEFORE = 52;

/**
 * A type's end, as the one shape a row may hold: a real day, OR a whole number
 * of weeks from 1 to `MAX_SALE_WEEKS_BEFORE`, OR neither. A day wins where both
 * arrive, since it is the more specific. Anything else is no end.
 */
export function normaliseSaleEnd(t: { saleEndsOn?: unknown; saleEndsWeeksBefore?: unknown }): { saleEndsOn: string | null; saleEndsWeeksBefore: number | null } {
  if (isDayKey(t.saleEndsOn)) return { saleEndsOn: t.saleEndsOn, saleEndsWeeksBefore: null };
  const w = typeof t.saleEndsWeeksBefore === "number" ? t.saleEndsWeeksBefore : t.saleEndsWeeksBefore == null || t.saleEndsWeeksBefore === "" ? NaN : Number(t.saleEndsWeeksBefore);
  if (Number.isInteger(w) && w >= 1 && w <= MAX_SALE_WEEKS_BEFORE) return { saleEndsOn: null, saleEndsWeeksBefore: w };
  return { saleEndsOn: null, saleEndsWeeksBefore: null };
}

/** Does this type have an end at all? */
export const hasSaleEnd = (t: { saleEndsOn?: string | null; saleEndsWeeksBefore?: number | null }): boolean => t.saleEndsOn != null || t.saleEndsWeeksBefore != null;

/**
 * The last London day a type is on sale, or null for no end. `eventDay` is the
 * event's own London day (`londonDayKey(startsAt)`, or the first ten characters
 * of the editor's London wall-clock start).
 */
export function saleLastDay(t: { saleEndsOn?: string | null; saleEndsWeeksBefore?: number | null }, eventDay: string): string | null {
  if (t.saleEndsOn) return t.saleEndsOn;
  if (t.saleEndsWeeksBefore != null && t.saleEndsWeeksBefore > 0 && isDayKey(eventDay)) return shiftDayKey(eventDay, -7 * t.saleEndsWeeksBefore);
  return null;
}

/**
 * A fixed last day restated as "N weeks before" an event on `eventDay`: how a
 * copied event carries its early rate. A copy is re-dated, and a rate still
 * ending on this year's day would either be over before the copy opens or,
 * with no end at all, sell every place at the early price. Weeks before
 * follows the copy's own date instead.
 *
 * The nearest whole week, kept to what the form takes (1 to 52): a day under a
 * week before the event reads as one week, which ends the cheaper rate earlier
 * rather than later.
 */
export function weeksBeforeEvent(saleEndsOn: string, eventDay: string): number | null {
  if (!isDayKey(saleEndsOn) || !isDayKey(eventDay)) return null;
  const days = (Date.parse(`${eventDay}T00:00:00Z`) - Date.parse(`${saleEndsOn}T00:00:00Z`)) / 86_400_000;
  return Math.min(MAX_SALE_WEEKS_BEFORE, Math.max(1, Math.round(days / 7)));
}

/** Has this type stopped being sold? `today` is `londonDayKey(now)`. A type
 *  with no end never has. */
export const saleOver = (t: { onSaleUntil?: string | null }, today: string): boolean => t.onSaleUntil != null && today > t.onSaleUntil;

/**
 * The tiers a new event opens with: Standard £20, Member £15, Student £15. The
 * office edits or removes any of them per event.
 *
 * 🛑 STUDENT IS A CONCESSION. The mapping is "Standard = anyone, Member =
 * active members, Student = anyone", with "with valid student ID" as a NOTE
 * rather than an access rule. `concession` does not restrict who may book; the
 * select calls it "Students and concessions (self-declared)" (lib/ticket-audience.ts): the booker ticks that they are eligible, and nothing is checked. What it does is
 * keep the tier out of `deriveFromTiers`' headline public price
 * (services/events.ts). Without it, every event seeded from these defaults would
 * advertise £15 as its open public rate while the rate anyone can actually walk
 * up and pay is £20 — the misquote the flag exists to prevent.
 */
export const DEFAULT_EVENT_TICKET_TIERS: readonly EventTicketTier[] = [
  { label: "Standard", pricePennies: 2000, audience: "public", eligibility: null, concession: false },
  { label: "Member", pricePennies: 1500, audience: "members", eligibility: null, concession: false },
  { label: "Student", pricePennies: 1500, audience: "public", eligibility: "With valid student ID", concession: true },
];
