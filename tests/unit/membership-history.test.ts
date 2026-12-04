import { describe, expect, it } from "vitest";

import {
  HISTORY_RANGES,
  coverageNote,
  coversInstant,
  formerTenureLine,
  headcountAt,
  isHistoryRange,
  membershipTenure,
  monthEndInstant,
  monthsInRange,
  reportableMonths,
} from "../../src/lib/membership-history.js";

// The definition of "a member on this date", which exists in one place for the
// same reason the money rule does: the moment a second surface computes it its
// own way, two screens disagree about how many members the Society has.

const d = (s: string) => new Date(s);
const p = (memberId: string, startedAt: string, endedAt: string | null) => ({
  memberId,
  startedAt: d(startedAt),
  endedAt: endedAt ? d(endedAt) : null,
});

describe("whether a period covers an instant", () => {
  it("counts a still-running period from its start", () => {
    const run = p("m1", "2026-01-10T00:00:00Z", null);
    expect(coversInstant(run, d("2026-01-09T23:59:59Z"))).toBe(false);
    expect(coversInstant(run, d("2026-01-10T00:00:00Z"))).toBe(true);
    expect(coversInstant(run, d("2030-01-01T00:00:00Z"))).toBe(true);
  });

  it("is HALF-OPEN at the end, so a same-day rejoin is one member and not two", () => {
    // The end is exclusive. A run ending on the 30th and another beginning on the
    // 30th is one person on the 30th; counted inclusively they'd be two, and
    // across the 171 members with rejoin history that is a visible phantom bump.
    const ending = p("m1", "2026-01-01T00:00:00Z", "2026-01-30T00:00:00Z");
    const starting = p("m1", "2026-01-30T00:00:00Z", null);
    const instant = d("2026-01-30T00:00:00Z");
    expect(coversInstant(ending, instant)).toBe(false);
    expect(coversInstant(starting, instant)).toBe(true);
    expect(headcountAt([ending, starting], instant)).toBe(1);
  });
});

describe("the headcount", () => {
  it("counts distinct members, so two adjacent runs are one person", () => {
    // A tier change writes a new period. It must not double the member.
    const runs = [p("m1", "2026-01-01T00:00:00Z", "2026-06-01T00:00:00Z"), p("m1", "2026-06-01T00:00:00Z", null)];
    expect(headcountAt(runs, d("2026-07-01T00:00:00Z"))).toBe(1);
  });

  it("excludes someone who has left, which is the whole point of the table", () => {
    // `memberships` cannot answer this: it holds today's state, so a past date
    // returns today's members backdated and silently drops the leavers.
    const runs = [p("m1", "2020-01-01T00:00:00Z", "2022-01-01T00:00:00Z"), p("m2", "2020-01-01T00:00:00Z", null)];
    expect(headcountAt(runs, d("2021-06-01T00:00:00Z"))).toBe(2);
    expect(headcountAt(runs, d("2023-06-01T00:00:00Z"))).toBe(1);
  });

  it("counts nobody before anyone joined", () => {
    expect(headcountAt([p("m1", "2026-01-01T00:00:00Z", null)], d("2025-01-01T00:00:00Z"))).toBe(0);
  });
});

describe("months", () => {
  it("measures a month at its last instant, in UTC", () => {
    // Not the first of the month: a member who joins on the 3rd belongs to that
    // month, and measuring at the start would push them into the next bar.
    expect(monthEndInstant("2026-02").toISOString()).toBe("2026-02-28T23:59:59.999Z");
    expect(monthEndInstant("2024-02").toISOString()).toBe("2024-02-29T23:59:59.999Z");
    expect(monthEndInstant("2026-12").toISOString()).toBe("2026-12-31T23:59:59.999Z");
  });

  it("lists every month in a range, including the ends, across a year boundary", () => {
    expect(monthsInRange(d("2025-11-05T00:00:00Z"), d("2026-02-20T00:00:00Z"))).toEqual([
      "2025-11",
      "2025-12",
      "2026-01",
      "2026-02",
    ]);
  });
});

describe("coverage — what we were not recording is not zero", () => {
  const months = ["2026-05", "2026-06", "2026-07", "2026-08"];

  it("reports nothing at all before the first run", () => {
    expect(reportableMonths(months, null)).toEqual([]);
    expect(coverageNote(months, null)).toMatch(/No membership history has been recorded yet/);
  });

  it("drops the months that predate coverage rather than drawing them as zero", () => {
    // A chart that draws a confident zero across years the Society was busy is
    // worse than one that stops and says why.
    expect(reportableMonths(months, d("2026-07-15T00:00:00Z"))).toEqual(["2026-07", "2026-08"]);
    const note = coverageNote(months, d("2026-07-15T00:00:00Z"));
    expect(note).toContain("Membership history begins 15 July 2026.");
    expect(note).not.toContain("—");
    expect(note).toContain("2 earlier months are not shown");
    expect(note).toContain("not the same as nobody being a member");
  });

  it("says nothing when the whole range is covered", () => {
    expect(coverageNote(months, d("2020-01-01T00:00:00Z"))).toBeNull();
  });

  it("keeps a month whose END is covered even if it began before", () => {
    // Coverage starting mid-month still lets that month be measured, because the
    // measurement instant is the month's end.
    expect(reportableMonths(["2026-07"], d("2026-07-31T00:00:00Z"))).toEqual(["2026-07"]);
  });
});

describe("the ranges offered", () => {
  it("offers 12 months, 2, 5 and 10 years", () => {
    expect(HISTORY_RANGES.map((r) => r.key)).toEqual(["12m", "2y", "5y", "10y"]);
    expect(isHistoryRange("5y")).toBe(true);
    expect(isHistoryRange("7y")).toBe(false);
  });

  it("lets a ten-year range be ASKED for — coverage decides what comes back", () => {
    // The earliest real membership data anywhere is from April 2018 (WordPress),
    // so a ten-year request cannot be answered in full. That is handled by
    // coverage, not by hiding the option: the range stops being empty the moment
    // the data reaches back, with no code change.
    const tenYears = HISTORY_RANGES.find((r) => r.key === "10y");
    expect(tenYears?.months).toBe(120);
    const months = monthsInRange(d("2016-08-01T00:00:00Z"), d("2026-08-01T00:00:00Z"));
    expect(reportableMonths(months, d("2018-04-09T00:00:00Z")).at(0)).toBe("2018-04");
  });
});

/**
 * ONE PERSON'S TENURE — the figure behind "N years a member" on /account.
 *
 * 🛑 IT COMES FROM MEMBERSHIP, NOT FROM ACCOUNT AGE (`members.created_at`).
 * Two things follow from that and both are asserted here, because both are
 * ways of getting the same sentence wrong: a gap between two runs is not
 * membership, and no membership at all is nothing rather than nought.
 */
describe("membershipTenure", () => {
  const run = (startedAt: string, endedAt: string | null) => ({ startedAt: d(startedAt), endedAt: endedAt ? d(endedAt) : null });
  const now = d("2026-08-31T12:00:00Z");

  it("says nothing at all for somebody who has never been a member", () => {
    // Not "0 years a member" — a sentence about a person it is not about. A
    // contact created by an event booking has an account and no membership.
    expect(membershipTenure([], now)).toEqual({ since: null, until: null, years: null });
  });

  it("counts one open run up to today", () => {
    expect(membershipTenure([run("2019-10-01T00:00:00Z", null)], now).years).toBe(6);
  });

  it("EXCLUDES the gap between two runs", () => {
    // Lena Prior, the seeded former member: a member 2019-2021 and 2023-2024.
    // Six years have passed; she has been a member for three of them.
    const lena = [run("2019-10-01T00:00:00Z", "2021-10-01T00:00:00Z"), run("2023-10-01T00:00:00Z", "2024-10-01T00:00:00Z")];
    expect(membershipTenure(lena, now)).toEqual({ since: d("2019-10-01T00:00:00Z"), until: d("2024-10-01T00:00:00Z"), years: 3 });
  });

  it("has no `until` while a run is still open, even beside a closed one", () => {
    // A rejoiner: one finished run and one still going. The latest end date in
    // the rows is 2021, and reading it as "until" would date a membership that
    // is running today — which is the whole reason `formerTenureLine` asks for
    // this field rather than for the newest `endedAt` it can find.
    const rejoined = [run("2019-10-01T00:00:00Z", "2021-10-01T00:00:00Z"), run("2023-10-01T00:00:00Z", null)];
    expect(membershipTenure(rejoined, now).until).toBeNull();
  });

  it("dates `since` from the EARLIEST run, whatever order the rows arrive in", () => {
    const shuffled = [run("2023-10-01T00:00:00Z", "2024-10-01T00:00:00Z"), run("2019-10-01T00:00:00Z", "2021-10-01T00:00:00Z")];
    expect(membershipTenure(shuffled, now).since).toEqual(d("2019-10-01T00:00:00Z"));
  });

  it("MERGES overlapping runs instead of adding them", () => {
    // The reconciler cannot write two open runs, but the WordPress import can
    // land two records covering the same stretch — and adding those would hand
    // somebody twice the tenure they have.
    const overlapping = [run("2019-10-01T00:00:00Z", "2022-10-01T00:00:00Z"), run("2020-10-01T00:00:00Z", "2022-10-01T00:00:00Z")];
    expect(membershipTenure(overlapping, now).years).toBe(3);
  });

  it("rounds down, so a member of eleven months is not yet a member of a year", () => {
    expect(membershipTenure([run("2025-10-01T00:00:00Z", "2026-08-01T00:00:00Z")], now).years).toBe(0);
  });

  it("treats a future-dated run as no time at all rather than as negative time", () => {
    expect(membershipTenure([run("2027-01-01T00:00:00Z", null)], now).years).toBe(0);
  });
});

/**
 * THE SENTENCE A FORMER MEMBER READS ON HER OWN DASHBOARD.
 *
 * It sits above a card tagged "Former member", so it is in the past tense.
 * These are the ways of writing it wrongly: the count without the years it
 * covers, the years without the gap taken out, a boundary end date handing
 * somebody a year they were not a member for, and the past tense escaping onto
 * a member who is still here.
 */
describe("formerTenureLine", () => {
  const run = (startedAt: string, endedAt: string | null) => ({ startedAt: d(startedAt), endedAt: endedAt ? d(endedAt) : null });
  const now = d("2026-09-05T12:00:00Z");
  const lineFor = (periods: ReturnType<typeof run>[]) => formerTenureLine(membershipTenure(periods, now));

  it("is the seeded former member's line, verbatim", () => {
    // Lena Prior: 2019-2021 and 2023-2024. THREE, not the six years that have
    // passed and not the two of the last run — and the range spans both, so the
    // three has somewhere to sit.
    const lena = [run("2019-10-01T00:00:00Z", "2021-10-01T00:00:00Z"), run("2023-10-01T00:00:00Z", "2024-10-01T00:00:00Z")];
    expect(lineFor(lena)).toBe("3 years a member, 2019–2024");
  });

  it("says A member in <year> for less than a whole year", () => {
    // "0 years a member" is the sentence membershipTenure returns null to
    // avoid; a single calendar year needs no count beside it anyway.
    expect(lineFor([run("2024-02-01T00:00:00Z", "2024-11-01T00:00:00Z")])).toBe("A member in 2024");
  });

  it("keeps the range when a sub-year membership straddles new year", () => {
    // Three months, two calendar years. The count is still nothing worth
    // printing, and the range is still two numbers.
    expect(lineFor([run("2023-11-01T00:00:00Z", "2024-02-01T00:00:00Z")])).toBe("A member in 2023–2024");
  });

  it("says year, singular, for one", () => {
    expect(lineFor([run("2023-10-01T00:00:00Z", "2024-10-01T00:00:00Z")])).toBe("1 year a member, 2023–2024");
  });

  it("dates the END from the last instant HELD, not from the boundary", () => {
    // 🛑 A period is half-open — `[startedAt, endedAt)` — so a run ending
    // 1 Jan 2025 was a membership held through 31 Dec 2024. Reading the raw end
    // date's year gives 2025 and a year she was not a member for.
    expect(lineFor([run("2022-01-01T00:00:00Z", "2025-01-01T00:00:00Z")])).toBe("3 years a member, 2022–2024");
  });

  it("says nothing at all about somebody who is still a member", () => {
    expect(lineFor([run("2019-10-01T00:00:00Z", null)])).toBeNull();
    // And not about a rejoiner either: one open run and the past tense is off.
    expect(lineFor([run("2019-10-01T00:00:00Z", "2021-10-01T00:00:00Z"), run("2023-10-01T00:00:00Z", null)])).toBeNull();
  });

  it("says nothing at all about somebody who never was one", () => {
    expect(lineFor([])).toBeNull();
  });
});
