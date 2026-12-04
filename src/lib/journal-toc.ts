// Pure display grouping for an issue TOC: consecutive entries sharing a section
// become one group, numbering stays continuous across the issue. Used by the
// journal home (current issue) and the per-issue archive page.

import { monthYearKey } from "./format.js";

export type TocLike = { section: string | null };

export type TocGroup<T extends TocLike> = { section: string | null; entries: { entry: T; n: number }[] };

export function groupTocBySection<T extends TocLike>(toc: T[]): TocGroup<T>[] {
  const groups: TocGroup<T>[] = [];
  let n = 0;
  for (const entry of toc) {
    n += 1;
    const last = groups[groups.length - 1];
    if (last && last.section === entry.section) last.entries.push({ entry, n });
    else groups.push({ section: entry.section, entries: [{ entry, n }] });
  }
  return groups;
}

/** "VOL. 12 · NO. 1" (+ " · MON YEAR" when `withDate` and a date is present) —
 *  the issue label shared by the journal index, issue list and issue page. */
export function fmtIssue(
  i: { volume: number | null; number: number | null; publishedAt?: Date | null },
  opts: { withDate?: boolean } = {},
): string {
  const base = `VOL. ${i.volume} · NO. ${i.number}`;
  if (opts.withDate && i.publishedAt) {
    const d = monthYearKey(i.publishedAt.toISOString().slice(0, 10)).toUpperCase();
    return `${base} · ${d}`;
  }
  return base;
}
