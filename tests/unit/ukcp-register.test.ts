import { describe, expect, it } from "vitest";

import {
  dueRoundYear,
  FIVE_YEAR_INTRODUCED,
  firstFiveYear,
  firstRoundYear,
  fiveYearYearsAround,
  isDayKey,
  isFiveYearYear,
  isUkcpRound,
  roundDeadline,
  roundYearOf,
  submittableRegistrationYear,
} from "../../src/lib/registration-cycle";

// The UKCP register (docs/ukcp-reaccreditation.md): a registrant's five-year
// re-accreditation years, computed from their first registration date and
// their round, never entered.

describe("roundYearOf: the round year a day falls in, named by the year it ends in", () => {
  it("June round: 1 Jun – 31 May", () => {
    expect(roundYearOf("2019-05-31", "june")).toBe(2019);
    expect(roundYearOf("2019-06-01", "june")).toBe(2020);
    expect(roundYearOf("2019-06-12", "june")).toBe(2020);
    expect(roundYearOf("2019-12-31", "june")).toBe(2020);
  });

  it("October round: 1 Oct – 30 Sep", () => {
    expect(roundYearOf("2019-06-12", "october")).toBe(2019);
    expect(roundYearOf("2019-09-30", "october")).toBe(2019);
    expect(roundYearOf("2019-10-01", "october")).toBe(2020);
  });
});

describe("firstRoundYear: year 1 is the round year starting nearest the first registration", () => {
  it("the spec's June example: 12 June 2019 is year 1 = 2020", () => {
    expect(firstRoundYear("2019-06-12", "june")).toBe(2020);
  });

  it("registered just before a round starts: year 1 is the one about to start", () => {
    expect(firstRoundYear("2019-05-20", "june")).toBe(2020);
    expect(firstRoundYear("2010-09-25", "october")).toBe(2011);
  });

  it("registered just after a round starts: year 1 is the one that has started", () => {
    expect(firstRoundYear("2015-10-03", "october")).toBe(2016);
  });

  it("a date between rounds takes the nearer start", () => {
    // 15 Dec 2019 is 197 days after 1 Jun 2019 and 169 before 1 Jun 2020.
    expect(firstRoundYear("2019-12-15", "june")).toBe(2021);
    // 15 Nov 2019 is 167 days after 1 Jun 2019.
    expect(firstRoundYear("2019-11-15", "june")).toBe(2020);
  });

  it("a date exactly midway takes the earlier start, the round year it falls in", () => {
    // 1 Dec 2019: 183 days after 1 Jun 2019 and 183 before 1 Jun 2020.
    expect(firstRoundYear("2019-12-01", "june")).toBe(2020);
  });

  it("the same date can be a different year 1 in the other round", () => {
    expect(firstRoundYear("2019-06-12", "june")).toBe(2020);
    // Nearest October start to 12 Jun 2019 is 1 Oct 2019 (111 days), not 1 Oct 2018.
    expect(firstRoundYear("2019-06-12", "october")).toBe(2020);
    expect(firstRoundYear("2019-03-01", "october")).toBe(2019);
  });
});

describe("five-year re-accreditation years", () => {
  it("the Society introduced the five-year re-accreditation in 2017", () => {
    expect(FIVE_YEAR_INTRODUCED).toBe(2017);
  });

  it("June round: year 5, then every fifth year (12 June 2019 → 2024, 2029)", () => {
    expect(firstFiveYear("2019-06-12", "june")).toBe(2024);
    expect(isFiveYearYear(2024, "2019-06-12", "june")).toBe(true);
    expect(isFiveYearYear(2029, "2019-06-12", "june")).toBe(true);
    for (const annual of [2020, 2021, 2022, 2023, 2025, 2028]) expect(isFiveYearYear(annual, "2019-06-12", "june")).toBe(false);
  });

  it("the spec's windows example: a June registrant due in 2028 is next due in 2033", () => {
    expect(firstFiveYear("2023-06-05", "june")).toBe(2028);
    expect(fiveYearYearsAround("2023-06-05", "june", 2029)).toEqual({ last: 2028, next: 2033 });
  });

  it("October round counts the same way from its own year 1", () => {
    expect(firstFiveYear("2015-10-03", "october")).toBe(2020);
    expect(isFiveYearYear(2025, "2015-10-03", "october")).toBe(true);
    expect(isFiveYearYear(2024, "2015-10-03", "october")).toBe(false);
  });

  it("the 2017 rule: anyone whose year 5 came earlier did their first in 2017", () => {
    // June 2008: year 1 = 2009, year 5 = 2013, so 2017, 2022, 2027.
    expect(firstFiveYear("2008-06-01", "june")).toBe(2017);
    for (const y of [2017, 2022, 2027]) expect(isFiveYearYear(y, "2008-06-01", "june")).toBe(true);
    expect(isFiveYearYear(2013, "2008-06-01", "june")).toBe(false);
    expect(isFiveYearYear(2012, "2008-06-01", "june")).toBe(false);
    // October 2010: year 1 = 2011, year 5 = 2015, so 2017 too.
    expect(firstFiveYear("2010-09-25", "october")).toBe(2017);
  });

  it("the 2017 rule leaves a later year 5 alone", () => {
    // Year 1 = 2013, year 5 = 2017 exactly; year 1 = 2014, year 5 = 2018.
    expect(firstFiveYear("2012-06-01", "june")).toBe(2017);
    expect(firstFiveYear("2013-06-01", "june")).toBe(2018);
  });

  it("last and next around the year due next", () => {
    // Due 2027: the 2027 one is next (its deadline has not passed).
    expect(fiveYearYearsAround("2008-06-01", "june", 2027)).toEqual({ last: 2022, next: 2027 });
    // Once 2027's deadline has passed it is the last one.
    expect(fiveYearYearsAround("2008-06-01", "june", 2028)).toEqual({ last: 2027, next: 2032 });
    expect(fiveYearYearsAround("2019-06-12", "june", 2027)).toEqual({ last: 2024, next: 2029 });
  });

  it("an October registrant due this October is next until 31 Oct, then last", () => {
    // 1 Oct 2021: year 1 is 2022, so the first five-year is 2026, due 31 Oct 2026.
    expect(firstFiveYear("2021-10-01", "october")).toBe(2026);
    expect(fiveYearYearsAround("2021-10-01", "october", dueRoundYear("2026-10-12", "october"))).toEqual({ last: null, next: 2026 });
    expect(fiveYearYearsAround("2021-10-01", "october", dueRoundYear("2026-10-31", "october"))).toEqual({ last: null, next: 2026 });
    expect(fiveYearYearsAround("2021-10-01", "october", dueRoundYear("2026-11-01", "october"))).toEqual({ last: 2026, next: 2031 });
  });

  it("no last one before the first", () => {
    expect(fiveYearYearsAround("2008-06-01", "june", 2017)).toEqual({ last: null, next: 2017 });
    expect(fiveYearYearsAround("2008-06-01", "june", 2016)).toEqual({ last: null, next: 2017 });
    expect(fiveYearYearsAround("2023-06-05", "june", 2027)).toEqual({ last: null, next: 2028 });
  });
});

describe("the year due next moves on at the round's deadline", () => {
  it("each round's deadline is a month after its year ends", () => {
    expect(roundDeadline(2027, "june")).toBe("2027-06-30");
    expect(roundDeadline(2026, "october")).toBe("2026-10-31");
  });

  it("June round: the year just ended until 30 June, then the next", () => {
    expect(dueRoundYear("2026-05-31", "june")).toBe(2026); // the day the year ends
    expect(dueRoundYear("2026-06-01", "june")).toBe(2026); // the next year starts; still due
    expect(dueRoundYear("2026-06-29", "june")).toBe(2026);
    expect(dueRoundYear("2026-06-30", "june")).toBe(2026); // the deadline
    expect(dueRoundYear("2026-07-01", "june")).toBe(2027);
    expect(dueRoundYear("2026-10-12", "june")).toBe(2027);
  });

  it("October round: the year just ended until 31 October, then the next", () => {
    expect(dueRoundYear("2026-09-30", "october")).toBe(2026); // the day the year ends
    expect(dueRoundYear("2026-10-01", "october")).toBe(2026); // the next year starts; still due
    expect(dueRoundYear("2026-10-12", "october")).toBe(2026);
    expect(dueRoundYear("2026-10-30", "october")).toBe(2026);
    expect(dueRoundYear("2026-10-31", "october")).toBe(2026); // the deadline
    expect(dueRoundYear("2026-11-01", "october")).toBe(2027);
    expect(dueRoundYear("2027-02-15", "october")).toBe(2027);
  });

  it("June round: until the deadline, the year the annual renewal submits", () => {
    for (const day of ["2026-06-01", "2026-06-15", "2026-06-30"]) {
      expect(dueRoundYear(day, "june")).toBe(submittableRegistrationYear("june", new Date(`${day}T12:00:00Z`)));
    }
  });
});

describe("the register's inputs", () => {
  it("a stored calendar day, and nothing that only looks like one", () => {
    expect(isDayKey("2019-06-12")).toBe(true);
    expect(isDayKey("2019-02-29")).toBe(false);
    expect(isDayKey("2020-02-29")).toBe(true);
    expect(isDayKey("12/06/2019")).toBe(false);
    expect(isDayKey("")).toBe(false);
  });

  it("a round is june or october", () => {
    expect(isUkcpRound("june")).toBe(true);
    expect(isUkcpRound("october")).toBe(true);
    expect(isUkcpRound("June")).toBe(false);
    expect(isUkcpRound(null)).toBe(false);
  });
});
