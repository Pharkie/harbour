// The Committee overview's vocabulary: pure (no db/env), so the service that
// builds the figures and the admin page that draws them share one definition
// of what is shown and what is withheld. Docs: docs/roles.md, "Committee
// overview".

/** A count of 1 to 4 can identify a person in a small slice (one lapse in a
 *  month, a single donor), so it is withheld. Zero says nobody, and 5 or more
 *  says no one in particular. */
export const SMALL_COUNT_FLOOR = 5;
export const SMALL_COUNT_LABEL = "fewer than 5";

/** A figure as the overview carries it: the number, or null when withheld. */
export type Figure = number | null;

/** The count, or null where it is small enough to name a person. */
export const maskCount = (n: number): Figure => (n >= 1 && n < SMALL_COUNT_FLOOR ? null : n);

/** A group's total when a cell beside it is withheld: the VISIBLE cells'
 *  sum rounded to the nearest 10 ("about 640"), or "fewer than 5k" for k
 *  withheld cells where nothing is visible. */
export type RoundedTotal = { about: number } | { fewerThan: number };
export type Total = number | RoundedTotal;

/**
 * A group of counts printed beside their published total (the tiers of one
 * status, and the total over all tiers).
 *
 * 🛑 A TOTAL BESIDE HIDDEN CELLS GIVES THEM BACK: tiers 80, 1, 1 with a total
 * of 82 leave both hidden cells solvable (each is at least 1, so each is
 * exactly 1). And rounding the TRUE total still leaks at the boundary: 73
 * visible plus one hidden cell reads "about 70" only if the cell is 1. So
 * where any cell is withheld the total is worked out from the VISIBLE cells
 * alone, and carries nothing about the hidden ones.
 */
export function maskGroup(counts: readonly number[]): { cells: Figure[]; total: Total } {
  const cells = counts.map(maskCount);
  const hidden = cells.filter((f) => f === null).length;
  if (hidden === 0) return { cells, total: counts.reduce((a, n) => a + n, 0) };
  const visible = cells.reduce<number>((a, f) => a + (f ?? 0), 0);
  return { cells, total: visible === 0 ? { fewerThan: SMALL_COUNT_FLOOR * hidden } : { about: Math.round(visible / 10) * 10 } };
}

/** Money follows its payments: the amount of fewer than five payments names a
 *  person's gift as plainly as their count does. */
export const maskMoney = (pennies: number, payments: number): Figure => (maskCount(payments) === null ? null : pennies);

export const INCOME_KINDS = [
  { key: "membership", label: "Memberships" },
  { key: "events", label: "Events" },
  { key: "donation", label: "Donations" },
  { key: "journal", label: "Journal sales" },
] as const;
export type IncomeKind = (typeof INCOME_KINDS)[number]["key"];

export type OverviewMonth = { month: string; label: string };

export type OverviewData = {
  /** The day the figures were worked out (YYYY-MM-DD, London). */
  asAt: string;
  members: {
    /** The statuses across, the tiers down; the last row is every tier. */
    statuses: string[];
    rows: { tier: string; counts: Figure[] }[];
    all: Total[];
  };
  /** Renewals falling due in the next 60 days. */
  renewalsDue: Figure;
  movement: (OverviewMonth & { joined: Figure; renewed: Figure; lapsed: Figure })[];
  /** Net of refunds, in pennies; a month of fewer than five payments is withheld. */
  income: (OverviewMonth & Record<IncomeKind, Figure>)[];
  events: { title: string; date: string; places: Figure; income: Figure }[];
  /** Null where the journal is not part of this installation. */
  journal: null | { pageViews: number; fulltextViews: number; last12: { pageViews: number; fulltextViews: number }; monthly: (OverviewMonth & { fulltextViews: number })[] };
};
