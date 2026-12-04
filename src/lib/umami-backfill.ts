// The Umami backfill's pure half (docs/journal-stats.md, "The Umami backfill"):
// reading the rows Umami's database gives, and mapping an OJS address to the
// OJS submission id Harbour holds as `journal_articles.source_ref`
// ("ojs:sub:<id>"). The database half is services/journal-stats.ts
// `importUmamiUsage`; the script is scripts/ops/journal-umami-backfill.ts.

/** One line of the query's output: a day, an address, what happened there, how often. */
export type UmamiRow = { day: string; path: string; kind: "view" | "download"; n: number };

/** One article-day to import, keyed by OJS submission id. */
export type OjsDay = { ojsId: number; day: string; pageViews: number; downloads: number };

// `/ea/article/view/9826` is the article's page; `/ea/article/view/9826/1234`
// and `/ea/article/download/9826/1234` are a galley of it. OJS also answers
// with `/index.php/` in front, and a trailing slash.
const ARTICLE_PATH = /^\/(?:index\.php\/)?ea\/article\/(view|download)\/(\d+)(\/[^/]+)?\/?$/;

/** The OJS submission id an address belongs to, and whether it is the article's
 *  own page (`landing`) or one of its galleys. Null for any other address. */
export function ojsArticleFromPath(path: string): { ojsId: number; landing: boolean } | null {
  const m = ARTICLE_PATH.exec(path.trim());
  if (!m) return null;
  return { ojsId: Number(m[2]), landing: m[1] === "view" && !m[3] };
}

/** Parse the tab-separated output of `mysql -B -N` (day, path, kind, count). Blank lines are skipped. */
export function parseUmamiTsv(text: string): UmamiRow[] {
  const rows: UmamiRow[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    const [day, path, kind, n] = line.split("\t");
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || path == null || (kind !== "view" && kind !== "download") || !/^\d+$/.test(n ?? "")) {
      throw new Error(`Line ${i + 1} is not "day<TAB>path<TAB>view|download<TAB>count": ${JSON.stringify(line.slice(0, 120))}`);
    }
    rows.push({ day, path, kind, n: Number(n) });
  }
  return rows;
}

export type BackfillPlan = {
  days: OjsDay[];
  /** Addresses that are not an article, with what they carried. */
  unmatched: Map<string, { views: number; downloads: number }>;
  /** Page views of a galley's own viewer page: the article's page view came first, so these are not counted. */
  galleyViewerViews: number;
};

/** Fold Umami's rows into article-days. A page view counts on the article's
 *  own page only; a download counts on any address of the article (the event
 *  fires on the page where the galley link was clicked). Days on or after
 *  `until` are left out, so a run after cut-over imports only the OJS era. */
export function planBackfill(rows: UmamiRow[], until?: string): BackfillPlan {
  const byKey = new Map<string, OjsDay>();
  const unmatched = new Map<string, { views: number; downloads: number }>();
  let galleyViewerViews = 0;
  for (const r of rows) {
    if (until && r.day >= until) continue;
    const art = ojsArticleFromPath(r.path);
    if (!art) {
      const u = unmatched.get(r.path) ?? { views: 0, downloads: 0 };
      if (r.kind === "view") u.views += r.n;
      else u.downloads += r.n;
      unmatched.set(r.path, u);
      continue;
    }
    if (r.kind === "view" && !art.landing) {
      galleyViewerViews += r.n;
      continue;
    }
    const key = `${art.ojsId}|${r.day}`;
    const d = byKey.get(key) ?? { ojsId: art.ojsId, day: r.day, pageViews: 0, downloads: 0 };
    if (r.kind === "view") d.pageViews += r.n;
    else d.downloads += r.n;
    byKey.set(key, d);
  }
  return { days: [...byKey.values()], unmatched, galleyViewerViews };
}

/**
 * One row per (article, day). Two OJS ids can map to one Harbour article (a
 * retired joint review's and its kept review's, lib/joint-reviews.ts), and the
 * import SETS its columns: unsummed, the second row of a day would overwrite
 * the first, or, in one statement, make Postgres refuse the whole chunk.
 */
export function sumArticleDays<T extends { articleId: string; day: string; pageViews: number; downloads: number }>(rows: T[]): T[] {
  const out = new Map<string, T>();
  for (const r of rows) {
    const key = `${r.articleId} ${r.day}`;
    const had = out.get(key);
    if (had) {
      had.pageViews += r.pageViews;
      had.downloads += r.downloads;
    } else out.set(key, { ...r });
  }
  return [...out.values()];
}
