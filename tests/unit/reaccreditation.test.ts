import { describe, expect, it } from "vitest";

import {
  cleanActivityTypes,
  fiveYearBlockers,
  fiveYearFlags,
  fiveYearTotals,
  isHeldRenewal,
  renewalKindFor,
  summaryYears,
  summaryYearsOf,
  wordCount,
  type FiveYearInput,
  type SummaryYear,
} from "../../src/lib/reaccreditation";
import { CLIENT_SUPERVISION_HOURS_FLOOR, CPD_MIN_ANNUAL } from "../../src/lib/cpd";
import { submitBlockers } from "../../src/services/accreditation";

// The five-year re-accreditation's rules (docs/ukcp-reaccreditation.md,
// "Checks"): which kind a year's submission is, the four summary years, the
// checks that block submitting and the flags that do not.

describe("renewalKindFor: the five-year in the member's five-year years, annual otherwise", () => {
  it("the spec's June example: first registered 12 June 2019 re-accredits in 2024 and 2029", () => {
    expect([2023, 2024, 2025, 2028, 2029].map((y) => renewalKindFor(y, "2019-06-12", "june"))).toEqual(["annual", "five_year", "annual", "annual", "five_year"]);
  });

  it("registered before 2017 re-accredits in 2017, 2022 and 2027", () => {
    expect([2022, 2026, 2027].map((y) => renewalKindFor(y, "2008-06-01", "june"))).toEqual(["five_year", "annual", "five_year"]);
  });

  it("follows the round: the same date is a different year 1 in October", () => {
    // 3 Oct 2015: October year 1 = 2016, first five-year 2020, then 2025.
    expect(renewalKindFor(2025, "2015-10-03", "october")).toBe("five_year");
    // June year 1 = 2016 too (the nearest start, 1 Jun 2015), so 2020, 2025.
    expect(renewalKindFor(2026, "2015-10-03", "october")).toBe("annual");
  });

  it("no first registration date: annual until the officer sets one", () => {
    expect(renewalKindFor(2027, null, "june")).toBe("annual");
  });
});

describe("the four summary years", () => {
  it("are the four before the detailed year, oldest first", () => {
    expect(summaryYearsOf(2027)).toEqual([2023, 2024, 2025, 2026]);
  });

  it("a renewal the member sent in is held; a draft never sent is not", () => {
    expect(["submitted", "approved", "queried"].every(isHeldRenewal)).toBe(true);
    expect(isHeldRenewal("draft")).toBe(false);
  });

  const cpd = (type: number, hours: number) => ({ type, category: (type <= 4 ? "A" : "B") as "A" | "B", hours });

  it("each from the renewal Harbour holds, else the row entered, else missing", () => {
    const years = summaryYears(
      2027,
      "june",
      [
        { year: 2023, status: "approved", cpd: [cpd(1, 20), cpd(7, 10.25), cpd(1, 2)] },
        // A draft never sent: the member enters 2024 instead.
        { year: 2024, status: "draft", cpd: [cpd(2, 40)] },
        { year: 2026, status: "submitted", cpd: [] },
      ],
      [
        { year: 2024, categoryAHours: 18, categoryBHours: 9, activityTypes: [5, 2, 2, 11] },
        // Harbour holds 2026, so the row entered for it is not read.
        { year: 2026, categoryAHours: 99, categoryBHours: 99, activityTypes: [1] },
      ],
    );
    expect(years).toEqual([
      { year: 2023, periodLabel: "1 Jun 2022 – 31 May 2023", source: "renewal", categoryA: 22, categoryB: 10.3, activityTypes: [1, 7] },
      { year: 2024, periodLabel: "1 Jun 2023 – 31 May 2024", source: "entered", categoryA: 18, categoryB: 9, activityTypes: [2, 5] },
      { year: 2025, periodLabel: "1 Jun 2024 – 31 May 2025", source: "missing", categoryA: 0, categoryB: 0, activityTypes: [] },
      { year: 2026, periodLabel: "1 Jun 2025 – 31 May 2026", source: "renewal", categoryA: 0, categoryB: 0, activityTypes: [] },
    ]);
  });

  it("are labelled with the member's round's dates", () => {
    expect(summaryYears(2027, "october", [], []).map((y) => y.periodLabel)[0]).toBe("1 Oct 2022 – 30 Sept 2023");
  });
});

describe("helpers", () => {
  it("wordCount counts runs of non-space", () => {
    expect([wordCount(null), wordCount("   "), wordCount("Being  and\ntime,\tagain ")]).toEqual([0, 0, 4]);
  });

  it("cleanActivityTypes keeps the real types, once each, in order", () => {
    expect(cleanActivityTypes([3, "2", 9, 0, 2, 1.5, null])).toEqual([2, 3]);
  });
});

/** A complete five-year submission that meets every flag, to break one thing at a time. */
function complete(): FiveYearInput {
  const year = (y: number, a: number, b: number, types: number[], source: SummaryYear["source"] = "renewal"): SummaryYear => ({
    year: y,
    periodLabel: `year ${y}`,
    source,
    categoryA: a,
    categoryB: b,
    activityTypes: types,
  });
  return {
    cpd: [
      { type: 1, category: "A", hours: 20, evidenceFile: { name: "cert.pdf" }, eventSourced: false },
      { type: 2, category: "A", hours: 6, evidenceFile: null, eventSourced: true },
      { type: 7, category: "B", hours: 24, evidenceFile: { name: "notes.pdf" }, eventSourced: false },
    ],
    insuranceCoversOnline: false,
    reflection: { text: "What the work has asked of me.", file: null },
    summary: [year(2023, 30, 20, [1]), year(2024, 30, 20, [1]), year(2025, 30, 20, [7]), year(2026, 30, 20, [1], "entered")],
    clientHours: { privateClient: 500, institutionalClient: 100 },
    supervision: [{ confirmed: true, totalHours: 20 }],
  };
}

describe("fiveYearTotals: the four summary years plus the detailed year", () => {
  it("adds hours and Category A, and counts each activity type once", () => {
    expect(fiveYearTotals(complete().cpd, complete().summary)).toEqual({ hours: 250, categoryA: 146, activityTypes: [1, 2, 7] });
  });
});

describe("fiveYearBlockers: what stops a five-year being submitted", () => {
  it("nothing, once complete", () => {
    expect(fiveYearBlockers(complete())).toEqual([]);
  });

  it("a detailed-year CPD line with no file; a Society event is its own evidence", () => {
    const v = complete();
    v.cpd = [...v.cpd, { type: 5, category: "B", hours: 2, evidenceFile: null, eventSourced: false }, { type: 6, category: "B", hours: 1, evidenceFile: null, eventSourced: false }];
    expect(fiveYearBlockers(v)).toEqual(["CPD evidence"]);
  });

  it("the online-cover question unanswered; no is an answer", () => {
    expect(fiveYearBlockers({ ...complete(), insuranceCoversOnline: null })).toEqual(["Insurance cover for online work"]);
    expect(fiveYearBlockers({ ...complete(), insuranceCoversOnline: true })).toEqual([]);
  });

  it("a summary year with neither a renewal nor a row entered; zero hours entered is allowed", () => {
    const v = complete();
    v.summary = v.summary.map((y) => (y.year === 2024 || y.year === 2025 ? { ...y, source: "missing" as const } : y));
    expect(fiveYearBlockers(v)).toEqual(["Five years of CPD"]);
    v.summary = v.summary.map((y) => (y.source === "missing" ? { ...y, source: "entered" as const, categoryA: 0, categoryB: 0 } : y));
    expect(fiveYearBlockers(v)).toEqual([]);
  });

  it("the reflection neither typed nor uploaded", () => {
    expect(fiveYearBlockers({ ...complete(), reflection: { text: "  ", file: null } })).toEqual(["Personal reflection"]);
    expect(fiveYearBlockers({ ...complete(), reflection: { text: null, file: { name: "reflection.docx" } } })).toEqual([]);
  });
});

describe("fiveYearFlags: shortfalls flagged for the officer, never blocking", () => {
  const raised = (v: FiveYearInput) => fiveYearFlags(v).filter((f) => f.status === "unmet").map((f) => f.key);

  it("none on a submission that meets them all", () => {
    expect(raised(complete())).toEqual([]);
  });

  it("under 250 hours over the five years", () => {
    const v = complete();
    v.summary = v.summary.map((y) => (y.year === 2023 ? { ...y, categoryB: 19.9 } : y));
    expect(raised(v)).toEqual(["five-year-cpd"]);
    expect(fiveYearFlags(v)[0]?.detail).toBe("249.9h of 250h");
  });

  it("under 125 hours of Category A", () => {
    const v = complete();
    v.summary = v.summary.map((y) => ({ ...y, categoryA: 20, categoryB: 30 }));
    expect(raised(v)).toEqual(["five-year-category-a"]);
  });

  it("fewer than three activity types over the five years", () => {
    const v = complete();
    v.cpd = v.cpd.map((e) => ({ ...e, type: e.category === "A" ? 1 : 7 }));
    expect(raised(v)).toEqual(["five-year-types"]);
    expect(fiveYearFlags(v).find((f) => f.key === "five-year-types")?.detail).toBe("2 types");
  });

  it("a year entered by hand under 25 hours; a renewal's own year is not judged so", () => {
    const v = complete();
    v.summary = v.summary.map((y) => (y.year === 2026 ? { ...y, categoryA: 20, categoryB: 4 } : y.year === 2023 ? { ...y, categoryB: 46 } : y));
    // 2026, entered: 24h. 2023, a renewal: 76h.
    const flags = fiveYearFlags(v);
    expect(raised(v)).toEqual(["entered-years"]);
    expect(flags.find((f) => f.key === "entered-years")?.detail).toBe("year 2026: 24h");
  });

  it("supervision received under one hour to 30 client hours", () => {
    const v = complete();
    // 600 client hours want 20 confirmed hours; an unconfirmed block counts for nothing.
    v.supervision = [{ confirmed: true, totalHours: 19.5 }, { confirmed: false, totalHours: 40 }];
    expect(raised(v)).toEqual(["supervision-ratio"]);
    expect(fiveYearFlags(v).find((f) => f.key === "supervision-ratio")?.detail).toBe("19.5h confirmed for 600 client hours");
  });
});

describe("submitBlockers on a five-year re-accreditation", () => {
  // An annual-complete view, then the five-year's own parts.
  const annual = {
    insurance: { provider: "Balens", policyNo: "P-1", expiry: "2027-09-01", evidenceFile: { name: "cert.pdf", url: "/x" } },
    clientHours: { privateClient: 500, privateSupervisionProvided: 0, privateSupervisionPeer: 0, institutionName: null, institutionRole: null, institutionalClient: 100 },
    cpd: [
      { id: "a", type: 1, category: "A" as const, label: "", date: null, hours: 20, description: null, evidence: null, evidenceFile: { name: "c.pdf", url: "/c", mime: null }, eventSourced: false },
      { id: "b", type: 7, category: "B" as const, label: "", date: null, hours: 10, description: null, evidence: null, evidenceFile: null, eventSourced: false },
    ],
    cpdTotals: { categoryA: 20, categoryB: 10, combined: 30, minAnnual: 25, meetsAnnual: true, fiveYear: 250, minFiveYear: 250, fiveYearCycles: 5 },
    declarations: [{ key: "declComplaints", label: "", answer: false, detail: null }],
    supervision: [{ confirmed: true, totalHours: 20 } as never],
  };

  it("an annual renewal is judged on 25 evidenced hours, and none of the five-year's parts", () => {
    expect(submitBlockers({ ...annual, kind: "annual", fiveYear: null })).toEqual(["CPD evidence (at least 25 hours)"]);
  });

  it("a five-year adds its own checks, and tells the member about evidence once", () => {
    const fiveYear = {
      insuranceCoversOnline: null,
      reflection: { text: null, words: 0, file: null, url: null },
      summary: [...complete().summary],
      totals: { hours: 0, categoryA: 0, activityTypes: [] },
      flags: [],
    };
    expect(submitBlockers({ ...annual, kind: "five_year", fiveYear })).toEqual([
      "Insurance cover for online work",
      "CPD evidence",
      "Personal reflection",
    ]);
  });

  it("lists what is incomplete in the order of the form's steps", () => {
    const empty = {
      insurance: { provider: null, policyNo: null, expiry: null, evidenceFile: null },
      clientHours: { privateClient: 0, privateSupervisionProvided: 0, privateSupervisionPeer: 0, institutionName: null, institutionRole: null, institutionalClient: 0 },
      cpd: [{ ...annual.cpd[1]!, hours: 5 }],
      cpdTotals: { ...annual.cpdTotals, categoryA: 0, categoryB: 5, combined: 5, meetsAnnual: false },
      declarations: [{ key: "declComplaints", label: "", answer: null, detail: null }],
      supervision: [],
    };
    const fiveYear = {
      insuranceCoversOnline: null,
      reflection: { text: null, words: 0, file: null, url: null },
      summary: complete().summary.map((y) => ({ ...y, source: "missing" as const })),
      totals: { hours: 0, categoryA: 0, activityTypes: [] },
      flags: [],
    };
    expect(submitBlockers({ ...empty, kind: "five_year", fiveYear })).toEqual([
      "Fitness-to-practise declarations",
      "Insurance details",
      "Insurance certificate",
      "Insurance cover for online work",
      `Client and supervision hours (at least ${CLIENT_SUPERVISION_HOURS_FLOOR})`,
      "Supervisor confirmation",
      `CPD hours (at least ${CPD_MIN_ANNUAL})`,
      "CPD evidence",
      "Five years of CPD",
      "Personal reflection",
    ]);
    expect(submitBlockers({ ...empty, kind: "annual", fiveYear: null })).toEqual([
      "Fitness-to-practise declarations",
      "Insurance details",
      "Insurance certificate",
      `Client and supervision hours (at least ${CLIENT_SUPERVISION_HOURS_FLOOR})`,
      "Supervisor confirmation",
      `CPD hours (at least ${CPD_MIN_ANNUAL})`,
      `CPD evidence (at least ${CPD_MIN_ANNUAL} hours)`,
    ]);
  });
});
