// Journal content-statistics vocabulary shared by the stats service and the
// admin island (docs/journal-stats.md): the API payload shapes, the range
// options, and small pure helpers. Client-safe — no DB/env/service imports
// (see the shared-vocabulary rule in CLAUDE.md).

import { longDayKey } from "./format.js";

export type StatsRange = "30d" | "12m" | "all";

export const STATS_RANGES: { key: StatsRange; label: string }[] = [
  { key: "30d", label: "30 days" },
  { key: "12m", label: "12 months" },
  { key: "all", label: "All time" },
];

export function parseStatsRange(v: unknown): StatsRange {
  return v === "30d" || v === "12m" || v === "all" ? v : "30d";
}

// Two tiers of engagement (docs/journal-stats.md):
//  • pageViews     — the article page was opened (saw the abstract). Reach.
//  • fulltextViews — the full text was actually served (inline HTML or download).
//  • downloads     — galley downloads only, an incidental sub-detail of fulltext.
export type TopArticleRow = {
  id: string;
  title: string;
  byline: string;
  issueRef: string;
  access: "open" | "paywall";
  pageViews: number;
  fulltextViews: number;
  downloads: number;
};
export type TopIssueRow = { id: string; volume: number | null; number: number | null; title: string | null; fulltextViews: number; issuePdfViews: number };
export type TopAuthorRow = { id: string; name: string; fulltextViews: number };
export type MonthUsage = { month: string; pageViews: number; fulltextViews: number };
export type JournalStats = {
  range: StatsRange;
  totals: { pageViews: number; fulltextViews: number; issuePdfViews: number };
  topArticles: TopArticleRow[];
  topIssues: TopIssueRow[];
  topAuthors: TopAuthorRow[];
  /** Full-text views split by the article's access rule (paywall drop-off). */
  access: { open: number; paywall: number };
  /** Always the last 12 calendar months, independent of `range`. */
  monthly: MonthUsage[];
  /** Figures before this day ("YYYY-MM-DD") include ones imported from Umami; null when none were. */
  importedBefore: string | null;
};

/** The one line that says which figures came from Umami, or null when none did. */
export function importedNote(importedBefore: string | null): string | null {
  if (!importedBefore) return null;
  return `Figures before ${longDayKey(importedBefore)} are from Umami.`;
}

/** The trailing `n` calendar months as "YYYY-MM", oldest first — for filling
 *  the trend's empty months with zeroes. */
export function lastMonths(n: number, now: Date = new Date()): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  d.setUTCMonth(d.getUTCMonth() - (n - 1));
  for (let i = 0; i < n; i++) {
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return out;
}
