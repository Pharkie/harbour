// The five-year re-accreditation's rules, as pure functions on what a
// submission holds (docs/ukcp-reaccreditation.md, "Checks").
//
// Client-safe `lib/`: no db, no env, no service imports. The member's form, the
// officer's review screen and the submit gate in services/accreditation.ts all
// judge a five-year submission with these, so they cannot disagree.
//
// In a registrant's five-year year the year's submission IS the five-year
// re-accreditation: the annual renewal's form and checks, plus the online-cover
// question, a summary of the four years before it, and a personal reflection.

import { CPD_ACTIVITY_TYPES, CPD_MIN_ANNUAL, CPD_MIN_FIVE_YEAR } from "./cpd.js";
import { isFiveYearYear, periodLabel, type UkcpRound } from "./registration-cycle.js";

/** An annual renewal, or the five-year re-accreditation that replaces it in a
 *  registrant's five-year years. */
export const RENEWAL_KINDS = ["annual", "five_year"] as const;
export type RenewalKind = (typeof RENEWAL_KINDS)[number];
export const RENEWAL_KIND_LABELS: Record<RenewalKind, string> = { annual: "Annual renewal", five_year: "Five-year re-accreditation" };

/** What the member pays for, by kind and period, in the same words on Stripe's
 *  Checkout page and on the payment receipt: "UKCP five-year re-accreditation
 *  fee, 1 Jun 2025 – 31 May 2026". */
export function ukcpFeeItem(kind: RenewalKind, year: number, round: UkcpRound): string {
  return `${kind === "five_year" ? "UKCP five-year re-accreditation fee" : "UKCP registration renewal fee"}, ${periodLabel(year, round)}`;
}

/** Category A hours the five years need, of the 250. */
export const CPD_MIN_FIVE_YEAR_CATEGORY_A = 125;
/** Different activity types the five years need. */
export const CPD_MIN_FIVE_YEAR_TYPES = 3;
/** Client hours one hour of supervision received covers. */
export const CLIENT_HOURS_PER_SUPERVISION_HOUR = 30;
/** The reflection's length, about. A guide for the word count, never a rule. */
export const REFLECTION_WORDS = 1000;
/** The five-year's evidence rule as members are told it: the start panel and
 *  the CPD step (and, in its own words, the heads-up email). A Society event's
 *  line still counts as evidenced, but no member is promised it: before
 *  cut-over the Society's events are evidenced the old way. */
export const FIVE_YEAR_EVIDENCE = "For this year your CPD activities need evidence, for example a certificate, a receipt or another record.";

/** The reflection's upload: one Word or PDF file. */
export const REFLECTION_FILE_TYPES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

/**
 * The kind of submission for the round year `year`: the five-year
 * re-accreditation in one of the registrant's five-year years, otherwise the
 * annual renewal. A registrant with no first registration date set has no
 * five-year years and files annual renewals until the officer sets it.
 */
export function renewalKindFor(year: number, firstRegistered: string | null, round: UkcpRound): RenewalKind {
  return firstRegistered && isFiveYearYear(year, firstRegistered, round) ? "five_year" : "annual";
}

/** The four round years a five-year re-accreditation for `year` summarises, the
 *  four before it, oldest first. */
export const summaryYearsOf = (year: number): number[] => [year - 4, year - 3, year - 2, year - 1];

/** Words in a piece of text, as a word processor counts them: runs of
 *  non-space. Zero for none. */
export function wordCount(text: string | null | undefined): number {
  const t = text?.trim();
  return t ? t.split(/\s+/).length : 0;
}

/** Hours to one decimal place, as the form rounds them. */
const round1 = (n: number): number => Math.round(n * 10) / 10;
const sum = (ns: number[]): number => round1(ns.reduce((s, n) => s + n, 0));

const VALID_TYPES = new Set(CPD_ACTIVITY_TYPES.map((a) => a.type));

/** The activity types a member typed for a summary year, as stored: the real
 *  ones (1–8), once each, in order. */
export function cleanActivityTypes(types: readonly unknown[]): number[] {
  return [...new Set(types.map(Number).filter((t) => Number.isInteger(t) && VALID_TYPES.has(t)))].sort((a, b) => a - b);
}

/**
 * One of the four summary years. `renewal`: computed from the member's renewal
 * for the year, which Harbour holds. `entered`: typed by the member, because
 * Harbour holds no renewal of theirs for it. `missing`: neither yet.
 */
export type SummaryYear = {
  year: number;
  periodLabel: string;
  source: "renewal" | "entered" | "missing";
  categoryA: number;
  categoryB: number;
  activityTypes: number[];
};

/** Does a submission in this status count as a renewal Harbour holds, for a
 *  summary year? One the member has sent in does, whatever became of it; a
 *  draft never sent is not a renewal, so the member enters that year. */
export const isHeldRenewal = (status: string): boolean => status !== "draft";

/** A renewal of the member's for a summary year, with its CPD. */
export type HeldRenewal = { year: number; status: string; cpd: ReadonlyArray<{ type: number; category: "A" | "B"; hours: number }> };
export type EnteredYear = { year: number; categoryAHours: number; categoryBHours: number; activityTypes: readonly number[] };

/** The four summary years for a five-year re-accreditation for `year`: each
 *  from the member's renewal for it when Harbour holds one, else the row they
 *  entered, else missing. A renewal wins over an entered row. */
export function summaryYears(year: number, round: UkcpRound, held: readonly HeldRenewal[], entered: readonly EnteredYear[]): SummaryYear[] {
  return summaryYearsOf(year).map((y) => {
    const label = periodLabel(y, round);
    const renewal = held.find((h) => h.year === y && isHeldRenewal(h.status));
    if (renewal) {
      return {
        year: y,
        periodLabel: label,
        source: "renewal" as const,
        categoryA: sum(renewal.cpd.filter((e) => e.category === "A").map((e) => e.hours)),
        categoryB: sum(renewal.cpd.filter((e) => e.category === "B").map((e) => e.hours)),
        activityTypes: cleanActivityTypes(renewal.cpd.map((e) => e.type)),
      };
    }
    const row = entered.find((e) => e.year === y);
    if (row) return { year: y, periodLabel: label, source: "entered" as const, categoryA: round1(row.categoryAHours), categoryB: round1(row.categoryBHours), activityTypes: cleanActivityTypes(row.activityTypes) };
    return { year: y, periodLabel: label, source: "missing" as const, categoryA: 0, categoryB: 0, activityTypes: [] };
  });
}

/** The five years' CPD: the four summary years plus the detailed year. */
export type FiveYearTotals = { hours: number; categoryA: number; activityTypes: number[] };

export function fiveYearTotals(detailed: ReadonlyArray<{ type: number; category: "A" | "B"; hours: number }>, summary: readonly SummaryYear[]): FiveYearTotals {
  const detailedA = sum(detailed.filter((e) => e.category === "A").map((e) => e.hours));
  const detailedAll = sum(detailed.map((e) => e.hours));
  return {
    hours: sum([detailedAll, ...summary.map((s) => s.categoryA + s.categoryB)]),
    categoryA: sum([detailedA, ...summary.map((s) => s.categoryA)]),
    activityTypes: cleanActivityTypes([...detailed.map((e) => e.type), ...summary.flatMap((s) => s.activityTypes)]),
  };
}

/** What the five-year checks read from a submission. */
export type FiveYearInput = {
  /** The detailed year's CPD lines. */
  cpd: ReadonlyArray<{ type: number; category: "A" | "B"; hours: number; evidenceFile: unknown; eventSourced: boolean }>;
  insuranceCoversOnline: boolean | null;
  reflection: { text: string | null; file: unknown };
  summary: readonly SummaryYear[];
  clientHours: { privateClient: number; institutionalClient: number };
  supervision: ReadonlyArray<{ confirmed: boolean; totalHours: number }>;
};

/** A detailed-year CPD line with no evidence: no file, and not a Society event
 *  (attendance is an event's evidence). */
const unevidenced = (e: FiveYearInput["cpd"][number]): boolean => !e.evidenceFile && !e.eventSourced;

/**
 * What stops a five-year re-accreditation being submitted, beyond the annual
 * renewal's own checks, one line each for the member.
 *
 * Every detailed-year CPD line evidenced replaces the annual rule of 25
 * evidenced hours, which it implies once the year has its 25 hours (a check of
 * its own), so the member is told about evidence once.
 */
export function fiveYearBlockers(v: FiveYearInput): string[] {
  const missing: string[] = [];
  const without = v.cpd.filter(unevidenced).length;
  if (without > 0) missing.push("CPD evidence");
  if (v.insuranceCoversOnline === null) missing.push("Insurance cover for online work");
  if (v.summary.some((s) => s.source === "missing")) missing.push("Five years of CPD");
  if (!v.reflection.text?.trim() && !v.reflection.file) missing.push("Personal reflection");
  return missing;
}

/** One five-year flag for the Registration Officer: met, or raised. Flags never
 *  block: the committee's answer to a shortfall is requirements within a time
 *  period, which needs the submission in front of it. */
export type FiveYearFlag = { key: string; label: string; status: "met" | "unmet"; detail: string };

export function fiveYearFlags(v: FiveYearInput): FiveYearFlag[] {
  const totals = fiveYearTotals(v.cpd, v.summary);
  const thin = v.summary.filter((s) => s.source === "entered" && s.categoryA + s.categoryB < CPD_MIN_ANNUAL);
  const typed = v.summary.filter((s) => s.source === "entered");
  const clientHours = round1(v.clientHours.privateClient + v.clientHours.institutionalClient);
  const received = sum(v.supervision.filter((s) => s.confirmed).map((s) => s.totalHours));
  return [
    {
      key: "five-year-cpd",
      label: `CPD over five years (${CPD_MIN_FIVE_YEAR}h)`,
      status: totals.hours >= CPD_MIN_FIVE_YEAR ? "met" : "unmet",
      detail: `${totals.hours}h of ${CPD_MIN_FIVE_YEAR}h`,
    },
    {
      key: "five-year-category-a",
      label: `Category A over five years (${CPD_MIN_FIVE_YEAR_CATEGORY_A}h)`,
      status: totals.categoryA >= CPD_MIN_FIVE_YEAR_CATEGORY_A ? "met" : "unmet",
      detail: `${totals.categoryA}h of ${CPD_MIN_FIVE_YEAR_CATEGORY_A}h`,
    },
    {
      key: "five-year-types",
      label: `Activity types over five years (${CPD_MIN_FIVE_YEAR_TYPES})`,
      status: totals.activityTypes.length >= CPD_MIN_FIVE_YEAR_TYPES ? "met" : "unmet",
      detail: `${totals.activityTypes.length} ${totals.activityTypes.length === 1 ? "type" : "types"}`,
    },
    {
      key: "entered-years",
      label: `Years entered by hand (min ${CPD_MIN_ANNUAL}h each)`,
      status: thin.length === 0 ? "met" : "unmet",
      detail:
        typed.length === 0
          ? "None entered by hand"
          : thin.length === 0
            ? `${typed.length} entered, each ${CPD_MIN_ANNUAL}h or more`
            : thin.map((s) => `${s.periodLabel}: ${round1(s.categoryA + s.categoryB)}h`).join("; "),
    },
    {
      key: "supervision-ratio",
      label: `Supervision (1h to ${CLIENT_HOURS_PER_SUPERVISION_HOUR} client hours)`,
      status: received * CLIENT_HOURS_PER_SUPERVISION_HOUR >= clientHours ? "met" : "unmet",
      detail: `${received}h confirmed for ${clientHours} client hours`,
    },
  ];
}

/**
 * The five-year re-accreditation's own parts of a submission, for the member's
 * form and the officer's review screen. Null on an annual renewal.
 */
export type FiveYearView = {
  insuranceCoversOnline: boolean | null;
  /** The text, the uploaded file, or both, the file standing in for the text
   *  while it is there. `url` downloads it as one file: the uploaded one, else
   *  a PDF made from the text; null with neither. */
  reflection: { text: string | null; words: number; file: { name: string; mime: string | null } | null; url: string | null };
  /** The four years before the detailed year, oldest first. */
  summary: SummaryYear[];
  totals: FiveYearTotals;
  flags: FiveYearFlag[];
};
