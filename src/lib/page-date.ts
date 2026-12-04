/**
 * A PAGE'S DATE: the day a dated page speaks for, as "2026-03-27".
 *
 * Dated pages are for a News section: press releases and anything
 * time-sensitive, listed newest first. A date is optional on every page and is
 * the only thing that makes one "news": nothing else about a news item differs
 * from any other page.
 *
 * 🛑 IT LIVES IN THE PAGE'S CONTENT, NOT IN A COLUMN, like the heading and the
 * intro line beside it in the editor. So it goes live when the page is
 * published and not when the draft is saved, a restored version brings its
 * own date back, and the export carries it. A column would be the one field
 * on that screen that skipped Publish.
 *
 * 🛑 A CALENDAR DAY, NEVER AN INSTANT. "27 March 2026" is the day on the
 * submission's letterhead; storing it as a timestamp would move it a day
 * whenever the server and the reader disagree about midnight. The key is
 * formatted in UTC for the same reason (`longDayKey` in lib/format.ts).
 *
 * Client-safe and pure: the editor, the service and the renderer share it.
 */

const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day in `YYYY-MM-DD`. "2026-02-30" is shaped right and is
 *  not a day, so the parts are round-tripped through `Date.UTC`. */
export function isPageDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = DAY_KEY.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * Dated pages first, NEWEST first, then the undated ones in the order they came.
 *
 * 🛑 THE UNDATED KEEP THE TREE'S ORDER, which is the order the office set by
 * dragging. A page with no date has said nothing about when it belongs, so the
 * only order anybody chose for it is its place in the navigation. The sort is
 * stable, so two pages on one day keep that order too.
 *
 * A section where nothing is dated comes back exactly as it went in, in the
 * tree's order.
 */
export function newestFirst<T extends { date: string | null }>(pages: readonly T[]): T[] {
  return [...pages].sort((a, b) => {
    if (a.date && b.date) return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
    if (a.date) return -1;
    if (b.date) return 1;
    return 0;
  });
}
