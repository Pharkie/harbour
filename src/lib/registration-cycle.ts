// The UKCP registration CYCLE, as pure arithmetic on a date.
//
// Client-safe `lib/` per CLAUDE.md: no db, no env, no service imports. It lives
// here rather than in services/accreditation.ts because these are the rules the
// whole product has to agree on — the member's page, the reminder job, the
// officer's queue and the e2e suite — and importing a service to ask what year it
// is drags the database client into whatever asked.
//
// UKCP runs two rounds, and each registrant belongs to one: the June round's
// year runs 1 June – 31 May, the October round's 1 October – 30 September. A
// round year is named by the year it ENDS in. Every function here that answers
// "which year" or "which dates" takes the round. See docs/ukcp-reaccreditation.md.

import { londonDayKey, longDayKey, shortDayKey } from "./format.js";

/** UKCP's two rounds. A registrant is in the June round unless the Registration
 *  Officer sets October. */
export const UKCP_ROUNDS = ["june", "october"] as const;
export type UkcpRound = (typeof UKCP_ROUNDS)[number];
export const UKCP_ROUND_LABELS: Record<UkcpRound, string> = { june: "June", october: "October" };
export const isUkcpRound = (v: unknown): v is UkcpRound => typeof v === "string" && (UKCP_ROUNDS as readonly string[]).includes(v);

/** The month each round's year starts in (0-based): 1 June – 31 May, and
 *  1 October – 30 September. */
const ROUND_START_MONTH: Record<UkcpRound, number> = { june: 5, october: 9 };

/** The dates of one block of supervision as the claim states them, in the
 *  house range form `periodLabel` uses: "1 Jun 2024 – 31 May 2025", or "from
 *  1 Jun 2024" when no end date was given. Never "– now": an open end is what
 *  the member typed at the time, and a sign-off read later must not imply a
 *  supervisor they may since have left.
 *  Plain dates, never the stored "2024-06-01", on every screen that shows them.
 *  Null when there is no date at all. `fmt` formats each stored day. */
export function supervisionDates(fromDate: string | null, toDate: string | null, fmt: (day: string) => string = shortDayKey): string | null {
  if (fromDate && toDate) return `${fmt(fromDate)} – ${fmt(toDate)}`;
  if (fromDate) return `from ${fmt(fromDate)}`;
  if (toDate) return `to ${fmt(toDate)}`;
  return null;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** The first and last days of the round year `year`, and the day after it
 *  ends (when its submissions open), as stored days. June 2026: 2025-06-01 to
 *  2026-05-31, opening 2026-06-01. October 2026: 2025-10-01 to 2026-09-30,
 *  opening 2026-10-01. */
export function roundYearDays(year: number, round: UkcpRound): { first: string; last: string; opens: string } {
  const m = ROUND_START_MONTH[round];
  const opens = `${year}-${pad(m + 1)}-01`;
  const last = new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
  return { first: `${year - 1}-${pad(m + 1)}-01`, last, opens };
}

/** "1 Jun 2024 – 31 May 2025" in the June round, "1 Oct 2024 – 30 Sept 2025"
 *  in the October round, for the round year ending in `year`. */
export function periodLabel(year: number, round: UkcpRound): string {
  const { first, last } = roundYearDays(year, round);
  return `${shortDayKey(first)} – ${shortDayKey(last)}`;
}

/** The last day of the round year, written out for a sentence: "31 May 2026",
 *  "30 September 2026". */
export const roundYearEnds = (year: number, round: UkcpRound): string => longDayKey(roundYearDays(year, round).last);

/** The day the round year's submissions open, written out for a sentence:
 *  "1 June 2026", "1 October 2026". */
export const roundYearOpens = (year: number, round: UkcpRound): string => longDayKey(roundYearDays(year, round).opens);

/** The submission statuses that mean a renewal is IN for its cycle: sent, and
 *  not sent back. A draft and a queried one are still owed. */
export const RENEWAL_IN_STATUSES = ["submitted", "approved"] as const;

/** The round year in progress on `now`, named by the year it ends in. In the
 *  June round Jun–Dec belong to next May's year and Jan–May to this May's:
 *  13 Jun 2026 → 2027 (1 Jun 2026 – 31 May 2027). In the October round Oct–Dec
 *  belong to next September's: 13 Jun 2026 → 2026 (1 Oct 2025 – 30 Sept 2026).
 *
 *  🛑 Every function here that takes `now` reads the SOCIETY'S calendar day, the
 *  London one (`londonDayKey`), never the server's zone or UTC. Read in two
 *  clocks, the page and the submit gate disagree for the first hour of 1 June
 *  and 1 October under BST: one says the year has ended, the other that it is
 *  still running. */
export function currentRegistrationYear(round: UkcpRound, now: Date = new Date()): number {
  return roundYearOf(londonDayKey(now), round);
}

/** The most recent FINISHED round year — the one a renewal is actually *for*.
 *  You submit for the year just gone, not the one you're living in: that one
 *  (currentRegistrationYear) can be prepared early but only submitted once it
 *  ends. So the renewal defaults here, one behind the year in progress. */
export function submittableRegistrationYear(round: UkcpRound, now: Date = new Date()): number {
  return currentRegistrationYear(round, now) - 1;
}

/**
 * May a member START a renewal for this year?
 *
 * Two years only: the round year just finished (the one they are renewing for)
 * and the one they are living in (prepare early, submit when it ends). Any other
 * year would create a record for a year the platform never held.
 *
 * Relative to `now`, not a hardcoded floor, so it moves with the calendar and
 * needs nothing done to it each June or October.
 *
 * This governs STARTING one. Viewing an existing submission stays open and
 * needs no floor: nothing of the Society's earlier UKCP history is imported, so
 * a record can only exist for a year Harbour created.
 */
export function startableRegistrationYears(round: UkcpRound, now: Date = new Date()): number[] {
  return [submittableRegistrationYear(round, now), currentRegistrationYear(round, now)];
}

export function isStartableRegistrationYear(year: number, round: UkcpRound, now: Date = new Date()): boolean {
  return startableRegistrationYears(round, now).includes(year);
}

/** Has the round year ending in `year` finished as of `now`? Submission is
 *  allowed only for finished years. The deadline a month after that is
 *  advisory — late submissions are expected and never blocked, so there is no
 *  upper bound here. */
export function isCycleFinished(year: number, round: UkcpRound, now: Date = new Date()): boolean {
  // The year ends at the close of its last day: from 1 Jun or 1 Oct `year` in
  // London. Stored days compare as strings.
  return londonDayKey(now) >= roundYearDays(year, round).opens;
}

// ── The UKCP register: five-year re-accreditation years ─────────────────────
//
// docs/ukcp-reaccreditation.md, "The UKCP register". The five-year years are a
// pure function of the first registration date and the round, never stored.

/**
 * The year the Society introduced the five-year re-accreditation. Registrants
 * already registered five years or more then all did their first that year, so
 * no five-year year falls before it.
 */
export const FIVE_YEAR_INTRODUCED = 2017;

const DAY_MS = 86_400_000;

/** A stored calendar day ("2019-06-12") as UTC midnight, or null if it is not one. */
function dayUtc(day: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Rejects 2019-02-30 and the like, which Date.UTC would roll into March.
  return new Date(t).toISOString().slice(0, 10) === day ? t : null;
}

/** Is this a real calendar day written "YYYY-MM-DD"? */
export function isDayKey(day: string): boolean {
  return dayUtc(day) !== null;
}

/** The round year (named by the year it ends in) that contains `day`. In the
 *  June round, 12 Jun 2019 is in 2020 (1 Jun 2019 – 31 May 2020); in the October
 *  round, in 2019 (1 Oct 2018 – 30 Sep 2019). */
export function roundYearOf(day: string, round: UkcpRound): number {
  const t = dayUtc(day);
  if (t === null) throw new Error(`Not a calendar day: ${day}`);
  const d = new Date(t);
  return d.getUTCMonth() >= ROUND_START_MONTH[round] ? d.getUTCFullYear() + 1 : d.getUTCFullYear();
}

/**
 * Year 1 of a registration: the round year that STARTS nearest the first
 * registration date. Most registrants first registered at or around the start
 * of a round, a little before or a little after it. A date exactly midway
 * between two starts takes the earlier one, the round year it falls in.
 */
export function firstRoundYear(firstRegistered: string, round: UkcpRound): number {
  const t = dayUtc(firstRegistered);
  if (t === null) throw new Error(`Not a calendar day: ${firstRegistered}`);
  const containing = roundYearOf(firstRegistered, round);
  // The year containing the date started on or before it; the next starts after.
  const startOf = (year: number) => Date.UTC(year - 1, ROUND_START_MONTH[round], 1);
  const sinceStart = (t - startOf(containing)) / DAY_MS;
  const toNext = (startOf(containing + 1) - t) / DAY_MS;
  return toNext < sinceStart ? containing + 1 : containing;
}

/** A round's deadline, month and day: a month after its year ends. */
const ROUND_DEADLINE: Record<UkcpRound, string> = { june: "06-30", october: "10-31" };

/** The Society's deadline for the round year `year`, annual renewal or five-year
 *  alike: 30 Jun `year` in the June round, 31 Oct `year` in the October round,
 *  as a stored day. Advisory, as the annual one is: it paces, never blocks. */
export function roundDeadline(year: number, round: UkcpRound): string {
  return `${year}-${ROUND_DEADLINE[round]}`;
}

/**
 * The round year whose submission is due next, as of `today`: the year just
 * ended (the one being submitted now, as `submittableRegistrationYear` is in the
 * June round) until its deadline has passed, then the year in progress. So the
 * due year moves on at the deadline, not when a year starts or ends. On
 * 12 Oct 2026 it is 2026 in the October round (due 31 Oct 2026) and 2027 in the
 * June round (due 30 Jun 2027).
 */
export function dueRoundYear(today: string, round: UkcpRound): number {
  const ended = roundYearOf(today, round) - 1;
  return today <= roundDeadline(ended, round) ? ended : ended + 1;
}

/** The first five-year re-accreditation: year 5, or the year the Society introduced
 *  it for anyone whose year 5 came earlier. Then every fifth year. */
export function firstFiveYear(firstRegistered: string, round: UkcpRound): number {
  return Math.max(firstRoundYear(firstRegistered, round) + 4, FIVE_YEAR_INTRODUCED);
}

/** Is `year` one of this registrant's five-year re-accreditation years? */
export function isFiveYearYear(year: number, firstRegistered: string, round: UkcpRound): boolean {
  const first = firstFiveYear(firstRegistered, round);
  return year >= first && (year - first) % 5 === 0;
}

/**
 * The five-year years either side of the round year due next (`dueYear`, from
 * `dueRoundYear`): `next`, the first whose deadline has not passed, which may be
 * the one due now; and `last`, the one before it, filed or owed. `last` is null
 * before the first one.
 */
export function fiveYearYearsAround(firstRegistered: string, round: UkcpRound, dueYear: number): { last: number | null; next: number } {
  const first = firstFiveYear(firstRegistered, round);
  if (dueYear <= first) return { last: null, next: first };
  const next = first + Math.ceil((dueYear - first) / 5) * 5;
  return { last: next - 5, next };
}
