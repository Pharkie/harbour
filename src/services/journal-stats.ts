import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { and, desc, eq, gt, gte, inArray, or, sql, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { articleAuthors, articleUsageDaily, issueUsageDaily, journalArticles, journalAuthors, journalIssues } from "../db/schema/index.js";
import { bylineName } from "./article-byline.js";
import { csvCell } from "../lib/csv.js";
import { UUID_RE } from "../lib/ids.js";
import { parseStatsRange, type JournalStats, type MonthUsage, type StatsRange, type TopArticleRow, type TopAuthorRow, type TopIssueRow } from "../lib/journal-stats.js";
import { assertSection, type Actor } from "./authz.js";
import { issueName } from "../lib/issue-name.js";
import { KEPT_OJS_BY_RETIRED_OJS } from "../lib/joint-reviews.js";
import { ojsSubmissionId } from "../lib/ojs-article-urls.js";

// Payload shapes + range parsing are client-safe shared vocabulary — canonical
// copies in lib/journal-stats.ts; re-exported here for service-side callers.
export { parseStatsRange };
export type { JournalStats, MonthUsage, StatsRange, TopArticleRow, TopAuthorRow, TopIssueRow };

// Journal content statistics (docs/journal-stats.md). Capture is aggregate-only:
// a qualifying view/download becomes one UPSERT increment on a per-day counter —
// no per-visit rows, no PII, no per-member reading history. Reads roll those
// counters up by article/issue/author/access for the admin Stats page.

// ── Counting rules (COUNTER-inspired) ────────────────────────────────────────

// Dependency-free bot detection: the generic robot tokens, the major named
// crawlers, HTTP libraries, and headless browsers. An absent/blank UA counts as
// a bot (real browsers always send one). `(?<!cu)bot` spares the Cubot phone
// brand. Deliberately coarse — at this scale a rare false positive beats
// Googlebot dominating the numbers. Swap in a maintained list only if bot
// traffic visibly leaks through.
const BOT_RE =
  /(?<!cu)bot\b|bot[/\-_;)]|crawl|spider|slurp|archiver|scrape|fetcher|monitor(?:ing)?|headless|phantomjs|lighthouse|pagespeed|pingdom|uptime|facebookexternalhit|meta-externalagent|whatsapp|telegram|skypeuripreview|preview\b|curl|wget|python|libwww|httpclient|okhttp|go-http|java\/|node-fetch|axios/i;

/** Is this user-agent a crawler/bot/headless client we should not count? */
export function isBotUserAgent(ua: string | null | undefined): boolean {
  const s = (ua ?? "").trim();
  if (!s) return true;
  return BOT_RE.test(s);
}

/** Count this hit? Not a bot, and not signed-in staff (editors previewing their
 *  own content shouldn't inflate the numbers; ordinary members DO count). */
export function shouldCountUsage(actor: Actor, ua: string | null | undefined): boolean {
  if (actor && actor.role !== "member") return false;
  return !isBotUserAgent(ua);
}

/** Today as a Postgres `date` (UTC — one consistent bucket boundary). */
const todayUtc = (): string => new Date().toISOString().slice(0, 10);

// ── Capture ───────────────────────────────────────────────────────────────────
// 🛑 NOTHING IS COUNTED ON THE SERVER'S SAY-SO. A render or a file fetch alone
// counts nothing: most of what fetches a journal page is a crawler or a scraper
// posing as a browser, and OJS's server-side numbers were about three-quarters
// bots. The page carries a signed, single-use token (`usageToken`), and a hoisted
// script on the page sends it back (`recordUsageBeacon`) once the reader's
// browser has run it: a view on load, a download on a galley or issue-PDF click.
// So a direct fetch of a PDF is not a download, and a scraper that never runs
// the script counts nothing. The bot and staff rules apply again at the beacon.
//
// The increments below are what a verified beacon calls. Errors are swallowed
// to a log line: stats must never break or slow a page.

/** An article page the browser confirmed. Always a page view; also a full-text
 *  view when the page served the full text inline (entitled/open reader with an
 *  HTML body). A paywalled reader who only sees the abstract is a page view. */
async function incrementArticleView(articleId: string, fullText: boolean): Promise<void> {
  const ft = fullText ? 1 : 0;
  try {
    await db
      .insert(articleUsageDaily)
      .values({ articleId, day: todayUtc(), pageViews: 1, fulltextViews: ft })
      .onConflictDoUpdate({
        target: [articleUsageDaily.articleId, articleUsageDaily.day],
        set: { pageViews: sql`${articleUsageDaily.pageViews} + 1`, fulltextViews: sql`${articleUsageDaily.fulltextViews} + ${ft}` },
      });
  } catch (err) {
    console.error("[journal-stats] article view increment failed:", err);
  }
}

/** A galley download clicked on the article page: a full-text view, plus a
 *  `downloads` sub-count. The page view came from the same page's load. */
async function incrementArticleDownload(articleId: string): Promise<void> {
  try {
    await db
      .insert(articleUsageDaily)
      .values({ articleId, day: todayUtc(), fulltextViews: 1, downloads: 1 })
      .onConflictDoUpdate({
        target: [articleUsageDaily.articleId, articleUsageDaily.day],
        set: { fulltextViews: sql`${articleUsageDaily.fulltextViews} + 1`, downloads: sql`${articleUsageDaily.downloads} + 1` },
      });
  } catch (err) {
    console.error("[journal-stats] download increment failed:", err);
  }
}

/** A full-issue PDF clicked on the issue page: a full-text view of the bundle. */
async function incrementIssueDownload(issueId: string): Promise<void> {
  try {
    await db
      .insert(issueUsageDaily)
      .values({ issueId, day: todayUtc(), fulltextViews: 1 })
      .onConflictDoUpdate({
        target: [issueUsageDaily.issueId, issueUsageDaily.day],
        set: { fulltextViews: sql`${issueUsageDaily.fulltextViews} + 1` },
      });
  } catch (err) {
    console.error("[journal-stats] issue download increment failed:", err);
  }
}

// ── The page's token and its beacon ───────────────────────────────────────────

export type UsageKind = "article" | "issue";
export type UsageEvent = "view" | "download";

// A per-process key: a token outlives neither a restart nor a deploy, which
// loses at most one count from a page left open across one. Nothing to
// configure, nothing to rotate.
const TOKEN_KEY = randomBytes(32);
/** How long a rendered page may wait before its beacon (a long read, then a download). */
export const USAGE_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
/** Spent (nonce, event) pairs until their token expires: one view and one download per page load. */
const spent = new Map<string, number>();

const sign = (payload: string): string => createHmac("sha256", TOKEN_KEY).update(payload).digest("base64url");

/** The token a rendered page carries for its beacon. `fullText` is decided here,
 *  on the server, so a beacon cannot claim a full-text view the page did not serve. */
export function usageToken(kind: UsageKind, id: string, opts: { fullText?: boolean } = {}, now: number = Date.now()): string {
  const payload = [kind, id, opts.fullText ? "1" : "0", now.toString(36), randomBytes(9).toString("base64url")].join(".");
  return `${payload}.${sign(payload)}`;
}

/** The token's claims when it is genuine, for this target, and not expired; else null. */
export function verifyUsageToken(token: string, kind: UsageKind, id: string, now: number = Date.now()): { fullText: boolean; nonce: string; issuedAt: number } | null {
  const parts = token.trim().split(".");
  if (parts.length !== 6) return null;
  const [k, tid, ft, t, nonce, sig] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(sign(parts.slice(0, 5).join(".")));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (k !== kind || tid !== id) return null;
  const issuedAt = parseInt(t, 36);
  if (!Number.isFinite(issuedAt) || now - issuedAt > USAGE_TOKEN_TTL_MS || issuedAt - now > 60_000) return null;
  return { fullText: ft === "1", nonce, issuedAt };
}

/** Spend (nonce, event) once; false when it was already spent. */
function spend(nonce: string, event: UsageEvent, issuedAt: number, now: number): boolean {
  const key = `${nonce}:${event}`;
  if (spent.has(key)) return false;
  if (spent.size > 20_000) for (const [k, exp] of spent) if (exp < now) spent.delete(k);
  spent.set(key, issuedAt + USAGE_TOKEN_TTL_MS);
  return true;
}

/** A beacon from a journal page. Counts only for a genuine, unspent token, from
 *  a browser that is not a bot, signed in as anyone but staff. Returns whether
 *  it counted (the route answers 204 either way). */
export async function recordUsageBeacon(
  target: { kind: UsageKind; id: string },
  body: { token: string; event: UsageEvent },
  actor: Actor,
  ua: string | null | undefined,
  now: number = Date.now(),
): Promise<boolean> {
  if (!shouldCountUsage(actor, ua)) return false;
  const claims = verifyUsageToken(body.token, target.kind, target.id, now);
  if (!claims) return false;
  if (target.kind === "issue" && body.event !== "download") return false;
  if (!spend(claims.nonce, body.event, claims.issuedAt, now)) return false;
  if (target.kind === "issue") await incrementIssueDownload(target.id);
  else if (body.event === "view") await incrementArticleView(target.id, claims.fullText);
  else await incrementArticleDownload(target.id);
  return true;
}

/** The beacon's body: `<event> <token>`, as text (sendBeacon's plain string). */
export function parseUsageBeacon(text: string): { token: string; event: UsageEvent } | null {
  const m = /^(view|download) (\S{1,400})$/.exec(text.trim());
  return m ? { event: m[1] as UsageEvent, token: m[2]! } : null;
}

// ── Reads (admin Stats page; journal section) ─────────────────────────────────

// Every read sums Harbour's own counts with the days imported from Umami. An
// imported download is a full-text view too, as a Harbour one is.
export const PV = sql`(${articleUsageDaily.pageViews} + ${articleUsageDaily.importedPageViews})`;
export const FT = sql`(${articleUsageDaily.fulltextViews} + ${articleUsageDaily.importedDownloads})`;
const DL = sql`(${articleUsageDaily.downloads} + ${articleUsageDaily.importedDownloads})`;
const hasImported = or(gt(articleUsageDaily.importedPageViews, 0), gt(articleUsageDaily.importedDownloads, 0));

/** The first day with no imported figures after the last one that has them
 *  ("YYYY-MM-DD"), or null when nothing was imported (for `articleId`, or at all). */
async function importedBefore(where?: SQL): Promise<string | null> {
  const [row] = await db
    .select({ day: sql<string | null>`to_char(max(${articleUsageDaily.day}) + 1, 'YYYY-MM-DD')` })
    .from(articleUsageDaily)
    .where(where ? and(hasImported, where) : hasImported);
  return row?.day ?? null;
}

/** The range's inclusive start day (UTC), or null for all-time. */
function rangeStart(range: StatsRange): string | null {
  if (range === "all") return null;
  const days = range === "30d" ? 30 : 365;
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const TOP_ARTICLES = 50;
const TOP_PANEL = 8;

/** The Stats page payload: totals, leaderboards, access split, monthly trend. */
export async function getJournalStats(actor: Actor, range: StatsRange): Promise<JournalStats> {
  assertSection(actor, "journal", "read");
  const since = rangeStart(range);
  const inRange = since ? gte(articleUsageDaily.day, since) : undefined;

  const [totalsRow] = await db
    .select({
      pageViews: sql<number>`coalesce(sum(${PV}), 0)::int`,
      fulltextViews: sql<number>`coalesce(sum(${FT}), 0)::int`,
    })
    .from(articleUsageDaily)
    .where(inRange);
  const [issueTotalsRow] = await db
    .select({ n: sql<number>`coalesce(sum(${issueUsageDaily.fulltextViews}), 0)::int` })
    .from(issueUsageDaily)
    .where(since ? gte(issueUsageDaily.day, since) : undefined);

  // Top articles by full-text views (the honest "most read"), then bylines for
  // just those ids (two queries — an authors join inside the sum would multiply).
  const top = await db
    .select({
      id: journalArticles.id,
      title: journalArticles.title,
      access: journalArticles.access,
      volume: journalIssues.volume,
      number: journalIssues.number,
      issueId: journalArticles.issueId,
      pageViews: sql<number>`sum(${PV})::int`,
      fulltextViews: sql<number>`sum(${FT})::int`,
      downloads: sql<number>`sum(${DL})::int`,
    })
    .from(articleUsageDaily)
    .innerJoin(journalArticles, eq(journalArticles.id, articleUsageDaily.articleId))
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(inRange)
    .groupBy(journalArticles.id, journalArticles.title, journalArticles.access, journalIssues.volume, journalIssues.number, journalArticles.issueId)
    .orderBy(desc(sql`sum(${FT})`), desc(sql`sum(${PV})`))
    .limit(TOP_ARTICLES);
  const bylines = new Map<string, string>();
  if (top.length) {
    const rows = await db
      .select({ articleId: articleAuthors.articleId, byline: sql<string>`string_agg(${bylineName}, ', ' order by ${articleAuthors.position})` })
      .from(articleAuthors)
      .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
      .where(inArray(articleAuthors.articleId, top.map((t) => t.id)))
      .groupBy(articleAuthors.articleId);
    for (const r of rows) bylines.set(r.articleId, r.byline);
  }
  const topArticles: TopArticleRow[] = top.map((t) => ({
    id: t.id,
    title: t.title,
    byline: bylines.get(t.id) ?? "",
    issueRef: t.issueId == null ? "Unassigned" : issueName(t),
    access: t.access,
    pageViews: t.pageViews,
    fulltextViews: t.fulltextViews,
    downloads: t.downloads,
  }));

  // Top issues: article full-text views grouped by issue, merged with full-issue PDF views.
  const issueReads = await db
    .select({
      id: journalIssues.id,
      volume: journalIssues.volume,
      number: journalIssues.number,
      title: journalIssues.title,
      fulltextViews: sql<number>`sum(${FT})::int`,
    })
    .from(articleUsageDaily)
    .innerJoin(journalArticles, eq(journalArticles.id, articleUsageDaily.articleId))
    .innerJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(inRange)
    .groupBy(journalIssues.id, journalIssues.volume, journalIssues.number, journalIssues.title);
  const issuePdf = await db
    .select({ issueId: issueUsageDaily.issueId, n: sql<number>`sum(${issueUsageDaily.fulltextViews})::int` })
    .from(issueUsageDaily)
    .where(since ? gte(issueUsageDaily.day, since) : undefined)
    .groupBy(issueUsageDaily.issueId);
  const pdfByIssue = new Map(issuePdf.map((r) => [r.issueId, r.n]));
  const issuesById = new Map<string, TopIssueRow>();
  for (const r of issueReads) issuesById.set(r.id, { id: r.id, volume: r.volume, number: r.number, title: r.title, fulltextViews: r.fulltextViews, issuePdfViews: pdfByIssue.get(r.id) ?? 0 });
  for (const [issueId, n] of pdfByIssue) {
    if (!issuesById.has(issueId)) {
      const [iss] = await db.select({ id: journalIssues.id, volume: journalIssues.volume, number: journalIssues.number, title: journalIssues.title }).from(journalIssues).where(eq(journalIssues.id, issueId)).limit(1);
      if (iss) issuesById.set(issueId, { ...iss, fulltextViews: 0, issuePdfViews: n });
    }
  }
  const topIssues = [...issuesById.values()].sort((a, b) => b.fulltextViews + b.issuePdfViews - (a.fulltextViews + a.issuePdfViews)).slice(0, TOP_PANEL);

  // Top authors by full-text views (a multi-author article counts fully for each).
  const topAuthors = await db
    .select({ id: journalAuthors.id, name: journalAuthors.name, fulltextViews: sql<number>`sum(${FT})::int` })
    .from(articleUsageDaily)
    .innerJoin(articleAuthors, eq(articleAuthors.articleId, articleUsageDaily.articleId))
    .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
    .where(inRange)
    .groupBy(journalAuthors.id, journalAuthors.name)
    .orderBy(desc(sql`sum(${FT})`))
    .limit(TOP_PANEL);

  // Open-vs-paywall split, on full-text views (where the paywall drop-off shows).
  const accessRows = await db
    .select({ access: journalArticles.access, fulltextViews: sql<number>`sum(${FT})::int` })
    .from(articleUsageDaily)
    .innerJoin(journalArticles, eq(journalArticles.id, articleUsageDaily.articleId))
    .where(inRange)
    .groupBy(journalArticles.access);
  const access = { open: 0, paywall: 0 };
  for (const r of accessRows) access[r.access] = r.fulltextViews;

  // Monthly trend — always the trailing 12 calendar months (a 30-day window
  // makes a monthly chart meaningless). Missing months fill as zero client-side.
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCMonth(monthStart.getUTCMonth() - 11);
  const monthly = await db
    .select({
      month: sql<string>`to_char(${articleUsageDaily.day}, 'YYYY-MM')`,
      pageViews: sql<number>`sum(${PV})::int`,
      fulltextViews: sql<number>`sum(${FT})::int`,
    })
    .from(articleUsageDaily)
    .where(gte(articleUsageDaily.day, monthStart.toISOString().slice(0, 10)))
    .groupBy(sql`to_char(${articleUsageDaily.day}, 'YYYY-MM')`)
    .orderBy(sql`to_char(${articleUsageDaily.day}, 'YYYY-MM')`);

  return {
    range,
    totals: { pageViews: totalsRow?.pageViews ?? 0, fulltextViews: totalsRow?.fulltextViews ?? 0, issuePdfViews: issueTotalsRow?.n ?? 0 },
    topArticles,
    topIssues,
    topAuthors,
    access,
    monthly,
    importedBefore: await importedBefore(),
  };
}

/** One article's usage over the last 12 months — the detail-page inline line. */
export async function getArticleUsage(actor: Actor, articleId: string): Promise<{ pageViews: number; fulltextViews: number; importedBefore: string | null } | null> {
  assertSection(actor, "journal", "read");
  if (!UUID_RE.test(articleId)) return null;
  const since = rangeStart("12m")!;
  const [row] = await db
    .select({
      pageViews: sql<number>`coalesce(sum(${PV}), 0)::int`,
      fulltextViews: sql<number>`coalesce(sum(${FT}), 0)::int`,
    })
    .from(articleUsageDaily)
    .where(and(eq(articleUsageDaily.articleId, articleId), gte(articleUsageDaily.day, since)));
  return { pageViews: row?.pageViews ?? 0, fulltextViews: row?.fulltextViews ?? 0, importedBefore: await importedBefore(eq(articleUsageDaily.articleId, articleId)) };
}

/** One issue's usage over the last 12 months: its articles' views + its own PDF. */
export async function getIssueUsage(actor: Actor, issueId: string): Promise<{ pageViews: number; fulltextViews: number; issuePdfViews: number; importedBefore: string | null } | null> {
  assertSection(actor, "journal", "read");
  if (!UUID_RE.test(issueId)) return null;
  const since = rangeStart("12m")!;
  const [arts] = await db
    .select({ pageViews: sql<number>`coalesce(sum(${PV}), 0)::int`, fulltextViews: sql<number>`coalesce(sum(${FT}), 0)::int` })
    .from(articleUsageDaily)
    .innerJoin(journalArticles, eq(journalArticles.id, articleUsageDaily.articleId))
    .where(and(eq(journalArticles.issueId, issueId), gte(articleUsageDaily.day, since)));
  const [pdf] = await db
    .select({ n: sql<number>`coalesce(sum(${issueUsageDaily.fulltextViews}), 0)::int` })
    .from(issueUsageDaily)
    .where(and(eq(issueUsageDaily.issueId, issueId), gte(issueUsageDaily.day, since)));
  const imported = await importedBefore(sql`${articleUsageDaily.articleId} in (select ${journalArticles.id} from ${journalArticles} where ${journalArticles.issueId} = ${issueId})`);
  return { pageViews: arts?.pageViews ?? 0, fulltextViews: arts?.fulltextViews ?? 0, issuePdfViews: pdf?.n ?? 0, importedBefore: imported };
}

/** Full per-article usage report as CSV (every article with usage in range,
 *  not just the top 50) — mirrors OJS "Download Report". */
export async function journalStatsCsv(actor: Actor, range: StatsRange): Promise<string> {
  assertSection(actor, "journal", "read");
  const since = rangeStart(range);
  const inRange = since ? gte(articleUsageDaily.day, since) : undefined;
  const rows = await db
    .select({
      title: journalArticles.title,
      byline: sql<string>`coalesce((select string_agg(${bylineName}, ', ' order by ${articleAuthors.position}) from ${articleAuthors} join ${journalAuthors} on ${journalAuthors.id} = ${articleAuthors.authorId} where ${articleAuthors.articleId} = ${journalArticles.id}), '')`,
      volume: journalIssues.volume,
      number: journalIssues.number,
      issueId: journalArticles.issueId,
      access: journalArticles.access,
      pageViews: sql<number>`sum(${PV})::int`,
      fulltextViews: sql<number>`sum(${FT})::int`,
      downloads: sql<number>`sum(${DL})::int`,
    })
    .from(articleUsageDaily)
    .innerJoin(journalArticles, eq(journalArticles.id, articleUsageDaily.articleId))
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(inRange)
    .groupBy(journalArticles.id, journalArticles.title, journalIssues.volume, journalIssues.number, journalArticles.issueId, journalArticles.access)
    .orderBy(desc(sql`sum(${FT})`), desc(sql`sum(${PV})`));
  const esc = csvCell;
  const lines = ["Title,Authors,Issue,Access,Page views,Full-text views,Downloads"];
  for (const r of rows) {
    const issue = r.issueId == null ? "Unassigned" : issueName(r);
    lines.push([esc(r.title), esc(r.byline), esc(issue), r.access, r.pageViews, r.fulltextViews, r.downloads].join(","));
  }
  return lines.join("\n") + "\n";
}

// ── The Umami backfill (scripts/ops/journal-umami-backfill.ts) ─────────────────

/** Harbour's article id for each OJS submission id it holds (`source_ref` "ojs:sub:<id>"),
 *  and for each retired joint review's id the kept review's (lib/joint-reviews.ts),
 *  so its OJS-era readership is credited to the review that is still there. */
export async function articleIdsByOjsSubmission(): Promise<Map<number, string>> {
  const rows = await db
    .select({ id: journalArticles.id, ref: journalArticles.sourceRef })
    .from(journalArticles)
    .where(sql`${journalArticles.sourceRef} like 'ojs:sub:%'`);
  const out = new Map<number, string>();
  for (const r of rows) {
    const n = ojsSubmissionId(r.ref);
    if (n != null) out.set(n, r.id);
  }
  for (const [retired, kept] of KEPT_OJS_BY_RETIRED_OJS) {
    const keptId = out.get(kept);
    if (keptId && !out.has(retired)) out.set(retired, keptId);
  }
  return out;
}

/** Write imported article-days. The imported columns are SET to Umami's figures,
 *  never added to, so running the import again over the same days changes
 *  nothing, and a later run tops up only what is new. Harbour's own counts on
 *  the same day are untouched. */
export async function importUmamiUsage(days: { articleId: string; day: string; pageViews: number; downloads: number }[]): Promise<number> {
  const CHUNK = 1000;
  for (let i = 0; i < days.length; i += CHUNK) {
    const chunk = days.slice(i, i + CHUNK);
    await db
      .insert(articleUsageDaily)
      .values(chunk.map((d) => ({ articleId: d.articleId, day: d.day, importedPageViews: d.pageViews, importedDownloads: d.downloads })))
      .onConflictDoUpdate({
        target: [articleUsageDaily.articleId, articleUsageDaily.day],
        set: { importedPageViews: sql`excluded.imported_page_views`, importedDownloads: sql`excluded.imported_downloads` },
      });
  }
  return days.length;
}
