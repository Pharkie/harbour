// What "a member on this date" means — written once, on purpose.
//
// The money rule (lib/reports.ts) exists because the moment a second surface
// computes income its own way, two screens disagree and a finance number that
// disagrees with itself is worse than no number. A headcount is the same kind of
// number and the same trap is open: "members in June 2023" has at least three
// plausible readings — who started before then, who was active at the month end,
// who was active at any point during it — and they give different answers.
//
// So it is defined here, in a pure module both the service and the admin can
// import, and nothing computes it any other way.

import { longDate } from "./format.js";

/** A run of membership. `endedAt` null means still running. */
export type Period = { startedAt: Date; endedAt: Date | null; memberId: string };

export const HEADCOUNT_RULE =
  "A member counts on a date if a membership period had begun by then and had not ended. Someone who joined and left within a month counts on the days they were a member, not for the whole month.";

/**
 * Was this period running at `instant`?
 *
 * Half-open on purpose: `[startedAt, endedAt)`. A membership that ends on the
 * 30th and another that begins on the 30th is ONE member on the 30th, not two —
 * a rejoin the same day would otherwise show as a phantom extra person.
 */
export function coversInstant(p: Pick<Period, "startedAt" | "endedAt">, instant: Date): boolean {
  if (p.startedAt.getTime() > instant.getTime()) return false;
  return p.endedAt === null || p.endedAt.getTime() > instant.getTime();
}

/**
 * How many DISTINCT members were members at `instant`.
 *
 * Distinct because a member can hold several periods, and two adjacent runs (a
 * tier change writes one) must not count them twice.
 */
export function headcountAt(periods: Period[], instant: Date): number {
  const ids = new Set<string>();
  for (const p of periods) if (coversInstant(p, instant)) ids.add(p.memberId);
  return ids.size;
}

/**
 * ONE PERSON'S TENURE: when they first became a member, and how many whole years
 * they have actually been one.
 *
 * 🛑 IT IS DERIVED FROM MEMBERSHIP, NOT FROM THE ACCOUNT. `members.created_at`
 * is the day a ROW was made: read as tenure, a person who joined the Society in
 * 2011 and was imported from WordPress years later would have been a member
 * for nought years, and somebody who has never been a member at all would have
 * been one since the day the office typed their name in.
 *
 * 🛑 GAPS DO NOT COUNT, which is the whole reason it sums runs rather than
 * measuring from the first one. Somebody who was a member 2019–2021 and
 * rejoined in 2025 has been a member for three years, not six, and the sentence
 * on their account page says "a member", not "known to us".
 *
 * `since` is the FIRST run's start — the honest answer to "since when", and it
 * keeps the gap out of the years beside it rather than out of both.
 *
 * `until` is the LAST run's end, and null while ANY run is still open. That is
 * what makes it the safe half of a past-tense sentence: it cannot be read off
 * somebody who is still a member (see `formerTenureLine`).
 *
 * Null for somebody with no membership history: nothing, rather than a zero.
 * "0 years a member" is a worse sentence than no sentence, and for a contact who
 * has never joined it is not even about them.
 */
export function membershipTenure(
  periods: Pick<Period, "startedAt" | "endedAt">[],
  now: Date,
): { since: Date | null; until: Date | null; years: number | null } {
  if (periods.length === 0) return { since: null, until: null, years: null };
  // An open run counts up to today; a future-dated start counts as nothing
  // rather than as negative time.
  const spans = periods
    .map((p) => ({ from: p.startedAt.getTime(), to: Math.min((p.endedAt ?? now).getTime(), now.getTime()) }))
    .filter((s) => s.to > s.from)
    .sort((a, b) => a.from - b.from);

  const since = new Date(Math.min(...periods.map((p) => p.startedAt.getTime())));
  // One open run and there is no "until" to have — not the latest end date it
  // happens to hold alongside it, which would date a running membership.
  const ends = periods.flatMap((p) => (p.endedAt ? [p.endedAt.getTime()] : []));
  const until = ends.length === periods.length && ends.length > 0 ? new Date(Math.max(...ends)) : null;
  if (spans.length === 0) return { since, until, years: 0 };

  // OVERLAPS ARE MERGED, not added. The reconciler cannot write two open runs
  // (a partial unique index forbids it), but the WordPress import can land two
  // records covering the same stretch, and adding those would hand somebody
  // twice the tenure they have. Same reason `headcountAt` counts distinct ids.
  let ms = 0;
  let cur = spans[0]!;
  for (const s of spans.slice(1)) {
    if (s.from <= cur.to) cur = { from: cur.from, to: Math.max(cur.to, s.to) };
    else {
      ms += cur.to - cur.from;
      cur = s;
    }
  }
  ms += cur.to - cur.from;
  return { since, until, years: Math.floor(ms / (365.25 * 24 * 3600 * 1000)) };
}

/**
 * A FORMER MEMBER'S TENURE, IN THE PAST TENSE — "3 years a member, 2019–2024".
 *
 * 🛑 SAID, AND IN THE PAST TENSE. A line that reads as current ("since Tue 1
 * Oct 2019 · 3 years a member" above a card tagged "Former member") is wrong
 * about the tense; no line at all is wrong about the fact, because their years
 * with the Society happened and their own dashboard should say so (#457).
 *
 * The two halves answer different questions and both are needed. The COUNT is
 * years actually held, gaps excluded (`membershipTenure`), so a person who was a
 * member 2019–2021 and again 2023–2024 reads three and not six. The RANGE is
 * first start to last end, so the count has somewhere to sit — three years on
 * their own could be any three.
 *
 * Null while any run is open, which is the guard rather than a caller's
 * good manners: `until` is null for a current member, so the past tense is not
 * available to write about one.
 */
export function formerTenureLine(t: { since: Date | null; until: Date | null; years: number | null }): string | null {
  if (!t.since || !t.until || t.years === null) return null;
  const from = t.since.getFullYear();
  // 🛑 THE LAST INSTANT HELD, NOT THE BOUNDARY. A period is half-open —
  // `[startedAt, endedAt)`, the rule `coversInstant` is built on — so a run
  // ending 1 Jan 2025 is a membership held through 2024, and dating it 2025
  // hands somebody a year they were not a member for.
  const to = new Date(t.until.getTime() - 1).getFullYear();
  const range = from === to ? `${from}` : `${from}–${to}`;
  // Under a whole year there is no count worth printing: "0 years a member" is
  // the sentence `membershipTenure` returns null to avoid. The range carries it
  // alone, and reads as the plain fact it is.
  if (t.years < 1) return `A member in ${range}`;
  return `${t.years} ${t.years === 1 ? "year" : "years"} a member, ${range}`;
}

/** The instant a month is measured at: its LAST moment, UTC. */
export function monthEndInstant(ym: string): Date {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  // Day 0 of the next month is the last day of this one.
  return new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
}

/** `YYYY-MM` for each month in a range, oldest first. */
export function monthsInRange(from: Date, to: Date): string[] {
  const out: string[] = [];
  const cur = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
  const end = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1));
  while (cur.getTime() <= end.getTime()) {
    out.push(`${cur.getUTCFullYear()}-${String(cur.getUTCMonth() + 1).padStart(2, "0")}`);
    cur.setUTCMonth(cur.getUTCMonth() + 1);
  }
  return out;
}

/** The ranges the report offers. Ten years is deliberately absent — see below. */
export const HISTORY_RANGES = [
  { key: "12m", label: "12 months", months: 12 },
  { key: "2y", label: "2 years", months: 24 },
  { key: "5y", label: "5 years", months: 60 },
  { key: "10y", label: "10 years", months: 120 },
] as const;

export type HistoryRangeKey = (typeof HISTORY_RANGES)[number]["key"];

export const isHistoryRange = (s: string): s is HistoryRangeKey =>
  HISTORY_RANGES.some((r) => r.key === s);

/**
 * A month is only reportable once we were recording. Before that the honest
 * answer is "not recorded", NOT zero — a chart that draws a confident zero
 * across years the Society was busy is worse than one that stops.
 *
 * `coverageFrom` is null when nothing has been recorded at all, which is the
 * state before the first reconciler run.
 */
export function reportableMonths(months: string[], coverageFrom: Date | null): string[] {
  if (!coverageFrom) return [];
  return months.filter((m) => monthEndInstant(m).getTime() >= coverageFrom.getTime());
}

/**
 * What to tell the reader about the months we cannot answer for. Returns null
 * when the whole range is covered and there is nothing to explain.
 */
export function coverageNote(months: string[], coverageFrom: Date | null): string | null {
  if (!coverageFrom) {
    return "No membership history has been recorded yet. Figures appear from the first nightly run onwards.";
  }
  const missing = months.length - reportableMonths(months, coverageFrom).length;
  if (missing <= 0) return null;
  return `Membership history begins ${longDate(coverageFrom)}. The ${missing} earlier ${missing === 1 ? "month is" : "months are"} not shown, because we were not recording then, which is not the same as nobody being a member.`;
}
