import { describe, expect, it } from "vitest";

import {
  currentRegistrationYear,
  isCycleFinished,
  isStartableRegistrationYear,
  periodLabel,
  roundYearDays,
  roundYearEnds,
  roundYearOf,
  roundYearOpens,
  startableRegistrationYears,
  submittableRegistrationYear,
  UKCP_ROUNDS,
} from "../../src/lib/registration-cycle";

// The two UKCP rounds (docs/ukcp-reaccreditation.md, "How UKCP registration
// runs"): the June round's year is 1 Jun – 31 May, the October round's
// 1 Oct – 30 Sept, each named by the year it ends in. Every date is pinned, so
// this says what the rule IS rather than agreeing with whatever the code
// computes today.

const on = (iso: string) => new Date(`${iso}T12:00:00Z`);

describe("a round year's dates", () => {
  it("June round: 1 Jun of the year before to 31 May, opening 1 Jun", () => {
    expect(roundYearDays(2026, "june")).toEqual({ first: "2025-06-01", last: "2026-05-31", opens: "2026-06-01" });
    expect(periodLabel(2026, "june")).toBe("1 Jun 2025 – 31 May 2026");
    expect(roundYearEnds(2026, "june")).toBe("31 May 2026");
    expect(roundYearOpens(2026, "june")).toBe("1 June 2026");
  });

  it("October round: 1 Oct of the year before to 30 Sept, opening 1 Oct", () => {
    expect(roundYearDays(2026, "october")).toEqual({ first: "2025-10-01", last: "2026-09-30", opens: "2026-10-01" });
    expect(periodLabel(2026, "october")).toBe("1 Oct 2025 – 30 Sept 2026");
    expect(roundYearEnds(2026, "october")).toBe("30 September 2026");
    expect(roundYearOpens(2026, "october")).toBe("1 October 2026");
  });

  it("every day of a round year is in that year, and the day it opens is in the next", () => {
    for (const round of UKCP_ROUNDS) {
      const { first, last, opens } = roundYearDays(2027, round);
      expect(roundYearOf(first, round), `${round} first`).toBe(2027);
      expect(roundYearOf(last, round), `${round} last`).toBe(2027);
      expect(roundYearOf(opens, round), `${round} opens`).toBe(2028);
    }
  });
});

describe("the year in progress", () => {
  it("June round: moves on 1 June", () => {
    expect(currentRegistrationYear("june", on("2026-05-31"))).toBe(2026);
    expect(currentRegistrationYear("june", on("2026-06-01"))).toBe(2027);
    expect(currentRegistrationYear("june", on("2026-09-30"))).toBe(2027);
    expect(currentRegistrationYear("june", on("2026-10-01"))).toBe(2027);
  });

  it("October round: moves on 1 October, not 1 June", () => {
    expect(currentRegistrationYear("october", on("2026-05-31"))).toBe(2026);
    expect(currentRegistrationYear("october", on("2026-06-01"))).toBe(2026);
    expect(currentRegistrationYear("october", on("2026-09-30"))).toBe(2026);
    expect(currentRegistrationYear("october", on("2026-10-01"))).toBe(2027);
    expect(currentRegistrationYear("october", on("2026-12-31"))).toBe(2027);
    expect(currentRegistrationYear("october", on("2027-01-01"))).toBe(2027);
  });

  it("agrees with the round year the day falls in", () => {
    for (const round of UKCP_ROUNDS) {
      for (const day of ["2026-01-15", "2026-05-31", "2026-06-01", "2026-09-30", "2026-10-01", "2026-12-31"]) {
        expect(currentRegistrationYear(round, on(day)), `${round} ${day}`).toBe(roundYearOf(day, round));
      }
    }
  });
});

describe("the year a renewal is for: the one just finished", () => {
  it("June round", () => {
    expect(submittableRegistrationYear("june", on("2026-05-31"))).toBe(2025);
    expect(submittableRegistrationYear("june", on("2026-06-01"))).toBe(2026);
    expect(submittableRegistrationYear("june", on("2026-10-12"))).toBe(2026);
  });

  it("October round", () => {
    // 12 Oct 2026: 1 Oct 2025 – 30 Sept 2026 has just ended; it is the one renewed.
    expect(submittableRegistrationYear("october", on("2026-09-30"))).toBe(2025);
    expect(submittableRegistrationYear("october", on("2026-10-01"))).toBe(2026);
    expect(submittableRegistrationYear("october", on("2026-10-12"))).toBe(2026);
    // June 2027: the June round has moved on; the October round has not.
    expect(submittableRegistrationYear("october", on("2027-06-15"))).toBe(2026);
  });
});

describe("which years a renewal may be STARTED for", () => {
  it("the finished year and the one in progress, either side of the round's start", () => {
    expect(startableRegistrationYears("june", on("2026-05-31"))).toEqual([2025, 2026]);
    expect(startableRegistrationYears("june", on("2026-06-01"))).toEqual([2026, 2027]);
    expect(startableRegistrationYears("october", on("2026-09-30"))).toEqual([2025, 2026]);
    expect(startableRegistrationYears("october", on("2026-10-01"))).toEqual([2026, 2027]);
  });

  it("in August a June-round member may start 2027 and an October-round member may not", () => {
    expect(isStartableRegistrationYear(2027, "june", on("2026-08-19"))).toBe(true);
    expect(isStartableRegistrationYear(2027, "october", on("2026-08-19"))).toBe(false);
    expect(isStartableRegistrationYear(2025, "october", on("2026-08-19"))).toBe(true);
    expect(isStartableRegistrationYear(2025, "june", on("2026-08-19"))).toBe(false);
  });

  it("lines up with the submit gate, so you can always submit what you started", () => {
    for (const round of UKCP_ROUNDS) {
      for (const day of ["2026-05-31", "2026-06-01", "2026-09-30", "2026-10-01"]) {
        const [finished, inProgress] = startableRegistrationYears(round, on(day));
        expect(isCycleFinished(finished!, round, on(day)), `${round} ${day} finished`).toBe(true);
        expect(isCycleFinished(inProgress!, round, on(day)), `${round} ${day} in progress`).toBe(false);
      }
    }
  });
});

describe("the submit gate: a year is finished once the day after it begins, in London", () => {
  it("June round: from the first instant of 1 June, London time", () => {
    expect(isCycleFinished(2026, "june", new Date("2026-05-31T23:59:59+01:00"))).toBe(false);
    expect(isCycleFinished(2026, "june", new Date("2026-06-01T00:00:00+01:00"))).toBe(true);
  });

  it("October round: from the first instant of 1 October, London time, so not in June", () => {
    expect(isCycleFinished(2026, "october", new Date("2026-06-01T00:00:00+01:00"))).toBe(false);
    expect(isCycleFinished(2026, "october", new Date("2026-09-30T23:59:59+01:00"))).toBe(false);
    expect(isCycleFinished(2026, "october", new Date("2026-10-01T00:00:00+01:00"))).toBe(true);
  });

  it("a long-past year stays finished in either round (late is never blocked)", () => {
    expect(isCycleFinished(2024, "june", on("2026-10-12"))).toBe(true);
    expect(isCycleFinished(2024, "october", on("2026-10-12"))).toBe(true);
  });
});

// One clock, the Society's. 00:30 BST on 1 June and 1 October is still the day
// before in UTC, so a cycle read partly in UTC or in the server's own zone has
// the page naming one year while the submit gate still calls it running. In
// London the day has turned: both answers move together, whatever zone the
// process runs in.
describe("the year turns at midnight in London, for the page and the gate alike", () => {
  const cases = [
    { at: "2026-06-01T00:30:00+01:00", round: "june", inProgress: 2027 },
    { at: "2026-06-01T00:30:00+01:00", round: "october", inProgress: 2026 },
    { at: "2026-10-01T00:30:00+01:00", round: "june", inProgress: 2027 },
    { at: "2026-10-01T00:30:00+01:00", round: "october", inProgress: 2027 },
  ] as const;

  for (const { at, round, inProgress } of cases) {
    it(`${round} round at ${at}`, () => {
      const now = new Date(at);
      expect(currentRegistrationYear(round, now)).toBe(inProgress);
      expect(submittableRegistrationYear(round, now)).toBe(inProgress - 1);
      expect(startableRegistrationYears(round, now)).toEqual([inProgress - 1, inProgress]);
      // The year the page offers to submit is one the gate lets through, and the
      // one in progress is not.
      expect(isCycleFinished(inProgress - 1, round, now)).toBe(true);
      expect(isCycleFinished(inProgress, round, now)).toBe(false);
    });
  }
});
