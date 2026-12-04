import { eq, inArray, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { hcIssuePage, siteFiles } from "../db/schema/website.js";
import { HEADLINE_OPTIONS, matchesHaystack, splitHighlights, type SnippetPart } from "../lib/journal-search.js";
import { documentUrl, getFileForServing, membersOnlyFolderIds } from "./site-media.js";
import { siteFolders } from "../db/schema/website.js";
import { allText, extractPdfText, looksLikeTextLayer } from "./pdf-text.js";

/**
 * The newsletter back issues, in the archive search.
 *
 * The 26 issues are not modelled as articles, so a result here is a different
 * kind of answer from an article's: an ISSUE, named by the page it matched on
 * and linked to that page ("the April 2019 issue, page 14").
 *
 * 🛑 THE ISSUE'S NAME IS READ LIVE FROM `site_files.title` and is not stored
 * alongside the text. `issueTitle()` sets it at import ("Newsletter,
 * April 2012") and the Society can change it in Website → Files; a copy in
 * `hc_issue_page` would be stale from the next rename onwards.
 */

export type NewsletterHit = {
  fileId: string;
  /** As the Files library has it now — "Newsletter, April 2012". */
  title: string;
  /** Where the PDF is served from, with a `#page=N` fragment for the page that
   *  matched. The row's LINK is not always this: a viewer who may not open the
   *  file is sent to the member gate instead, exactly as `DocumentList` does on
   *  the archive page. */
  url: string;
  /** How many pages the issue has. */
  pageCount: number;
  /** The best-matching page, 1-based — what `url` points at and what the row
   *  says. Null when the issue matched on its TITLE alone, where no page is
   *  more the answer than any other. */
  page: number | null;
  /** Does opening this issue need a member? Inheritance already resolved by the
   *  same `membersOnlyFolderIds()` the serving route uses, so the label on the
   *  row and the answer at the door cannot disagree. */
  membersOnly: boolean;
  /** The matched words in context, or EMPTY for a viewer who may not read the
   *  issue. See below. */
  snippet: SnippetPart[];
};

/**
 * Store what was read out of one issue's PDF, a row per page.
 *
 * Idempotent, and a REPLACEMENT rather than an upsert: an issue re-extracted
 * from a corrected PDF may have fewer pages than it did, and upserting page by
 * page would leave the surplus tail of the old extraction behind — pages that
 * are in the index and not in the magazine. Delete-then-insert in one
 * transaction, so a reader never sees the gap.
 */
export async function saveIssuePages(siteFileId: string, pages: string[]): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(hcIssuePage).where(eq(hcIssuePage.siteFileId, siteFileId));
    if (pages.length === 0) return;
    await tx.insert(hcIssuePage).values(pages.map((text, i) => ({ siteFileId, pageNumber: i + 1, text })));
  });
}

/**
 * Read one issue out of storage and put its text in the archive search: the
 * job queued whenever a PDF is added to, replaced in or moved into the
 * archive folder (services/site-media.ts), replacing the box one-off
 * `scripts/ops/index-hermeneutic-circular.ts`, which stays for a rebuild of
 * the whole archive. A file deleted or moved out before the job ran is a
 * no-op; one that is not in storage throws, so the queue retries it. A scan
 * (no text layer) is stored with what little there is and logged.
 */
export async function indexIssue(fileId: string): Promise<void> {
  const [row] = await db
    .select({ contentType: siteFiles.contentType, title: siteFiles.title, inArchive: sql<boolean>`${siteFiles.folderId} = (select id from ${siteFolders} where system_key = 'newsletter-archive')` })
    .from(siteFiles)
    .where(eq(siteFiles.id, fileId))
    .limit(1);
  if (!row || row.contentType !== "application/pdf" || !row.inArchive) return;
  const stored = await getFileForServing(fileId);
  if (!stored) throw new Error(`newsletter-index: ${row.title} is not in storage`);
  const extracted = await extractPdfText(stored.bytes);
  if (!looksLikeTextLayer(extracted)) console.warn(`[newsletter-index] ${row.title}: ${extracted.pages.length} pages but only ${allText(extracted).length} characters. A scan?`);
  await saveIssuePages(fileId, extracted.pages);
}

/** Which issues are indexed, and how much text each holds. For the indexer's
 *  own report and its verification step — never for a request path. */
export async function indexedIssues(): Promise<{ fileId: string; title: string; pageCount: number; chars: number }[]> {
  return db
    .select({
      fileId: hcIssuePage.siteFileId,
      title: siteFiles.title,
      pageCount: sql<number>`count(*)::int`,
      chars: sql<number>`sum(length(${hcIssuePage.text}))::int`,
    })
    .from(hcIssuePage)
    .innerJoin(siteFiles, eq(siteFiles.id, hcIssuePage.siteFileId))
    .groupBy(hcIssuePage.siteFileId, siteFiles.title, siteFiles.sortOrder)
    .orderBy(siteFiles.sortOrder, siteFiles.title);
}

/**
 * The most issues one search will list.
 *
 * A common word — "therapy", "supervision" — is in all 26, and 26 rows of
 * newsletter stacked under the article results would bury what the page is
 * for. Five is enough to show the archive answers, ranked best first, and the
 * count beside them says how many there really are, so the cap never hides the
 * size of the answer.
 */
export const NEWSLETTER_RESULT_LIMIT = 5;

type IssueRow = { id: string; title: string; folderId: string | null; pageCount: number };
type Ranked = { rank: number; page: number };

/**
 * Issues matching `q`, with their relevance and their best page.
 *
 * 🛑 THE `where` IS WHAT MAKES THIS CHEAP. Selecting `ts_rank_cd(...)` for every
 * page whether it matched or not — which is what one query joining ranks to
 * titles would do — makes Postgres read positions out of all 952 vectors
 * whatever was asked. The GIN index exists to reject the rest first.
 *
 * An issue's rank is the SUM of its matching pages', so an issue that returns
 * to a subject across four pages outranks one that mentions it once. Its `page`
 * is the single best-matching page, which is what the row names and links to.
 *
 * 🛑 TWO WORDS MUST LAND ON THE SAME PAGE, and that is a real difference from
 * the article search, where they need only be in the same article. It follows
 * from the row being a page, and it is the RIGHT reading for this corpus rather
 * than a cost of it: a journal article is about one thing, so "both words
 * somewhere in it" means something. An issue of the Circular is forty pages of
 * unrelated pieces — a committee report, an obituary, three book reviews and
 * the small advertisements — so "both words somewhere in the issue" barely
 * narrows anything, while "both on one page" means they are in the same piece.
 * A quoted phrase is unaffected: it is already a proximity search.
 *
 * The text NEVER leaves Postgres.
 */
async function rankIssues(q: string): Promise<Map<string, Ranked>> {
  const rows = await db.execute<{ id: string; rank: number; page: number }>(sql`
    select ${hcIssuePage.siteFileId} as id,
           sum(ts_rank_cd(${hcIssuePage.searchTsv}, tsq, 32)) as rank,
           (array_agg(${hcIssuePage.pageNumber} order by ts_rank_cd(${hcIssuePage.searchTsv}, tsq, 32) desc,
                      ${hcIssuePage.pageNumber} asc))[1] as page
    from ${hcIssuePage}, websearch_to_tsquery('english', ${q}) tsq
    where ${hcIssuePage.searchTsv} @@ tsq
    group by ${hcIssuePage.siteFileId}
  `);
  return new Map(rows.map((r) => [r.id, { rank: Number(r.rank), page: Number(r.page) }]));
}

/**
 * Every indexed issue's metadata, newest first — no text, so this is 26 short
 * rows. The population the title match runs over, and where the page count and
 * the live library title come from.
 */
async function issuePopulation(): Promise<IssueRow[]> {
  return db
    .select({
      id: siteFiles.id,
      title: siteFiles.title,
      folderId: siteFiles.folderId,
      pageCount: sql<number>`count(*)::int`,
    })
    .from(hcIssuePage)
    .innerJoin(siteFiles, eq(siteFiles.id, hcIssuePage.siteFileId))
    .groupBy(siteFiles.id, siteFiles.title, siteFiles.folderId, siteFiles.sortOrder)
    .orderBy(siteFiles.sortOrder, siteFiles.title);
}

/**
 * Snippets quote the magazine's committee contact pages, so a surname search
 * could put a named person's personal email address in a result row — some of
 * them fourteen years old. The page is still FOUND by the name (the index is
 * untouched), but the snippet blanks the address.
 * Runs on the headline text, so a highlight mark around a neighbouring word
 * survives; an address the query itself marked is rare and is blanked whole.
 */
export function stripEmailAddresses(s: string): string {
  return s.replace(/(?:<b>|<\/b>)*[A-Za-z0-9._%+-]+(?:<b>|<\/b>)*@(?:<b>|<\/b>)*[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:<b>|<\/b>)*/g, "[email address]");
}

/**
 * Search the back issues.
 *
 * 🛑 MATCHING IS NOT GATED; QUOTING IS. That is the rule
 * `docs/journal-search-audit.md` sets for the paywalled articles, and it applies
 * here for the same reason plus one of its own: the newsletter
 * LISTING is public and only the bytes need a member. So a signed-out reader is
 * told the April 2019 issue discusses what they asked about — and is not shown
 * thirty words of it. Without that split the search box would be a way to read
 * a members-only magazine a fragment at a time.
 *
 * `canOpen` is the viewer's answer to `canReadMembersOnly()`, asked once per
 * request. It defaults to FALSE so a caller that forgets it under-shares rather
 * than leaks.
 *
 * Two matchers, as the article search has: the issue's PAGES in Postgres
 * (stemmed, ranked) and its TITLE in memory (substring, over the live library
 * title). The title is a date — "Newsletter, April 2012" — so a
 * reader who types the month and year they are after finds it, and one who
 * types the magazine's name gets its archive. `websearch_to_tsquery` would stem
 * that into nothing useful, and there are 26 rows, so this costs no query.
 */
export async function searchNewsletterIssues(
  q: string,
  opts: { canOpen?: boolean } = {},
): Promise<{ hits: NewsletterHit[]; total: number }> {
  const query = q.trim();
  if (!query) return { hits: [], total: 0 };

  const [pop, ranks] = await Promise.all([issuePopulation(), rankIssues(query)]);

  // A title match outranks every text match, the same way an author match does
  // in the article search: somebody typing "April 2019" wants that issue, not
  // the thirteen others that mention April 2019 in a diary column. `pop` is
  // already newest-first and `sort` is stable, so equal ranks stay in the
  // archive's own order.
  const TITLE_RANK = 1;
  const scored = pop
    .map((row) => ({ row, matched: ranks.get(row.id), titleMatch: matchesHaystack(row.title.toLowerCase(), query) }))
    .filter((s) => s.matched || s.titleMatch)
    .map((s) => ({ ...s, score: (s.matched?.rank ?? 0) + (s.titleMatch ? TITLE_RANK : 0) }))
    .sort((a, b) => b.score - a.score);

  const page = scored.slice(0, NEWSLETTER_RESULT_LIMIT);
  if (page.length === 0) return { hits: [], total: 0 };

  const covered = await membersOnlyFolderIds();
  // An UNFILED issue cannot inherit protection from anywhere, so it is public —
  // the same answer `getFileMetaForServing` gives.
  const isGated = (folderId: string | null): boolean => (folderId ? covered.has(folderId) : false);

  const snippets = await snippetsFor(
    page.filter((s) => s.matched).map((s) => ({ fileId: s.row.id, page: s.matched!.page })),
    query,
    // The ids this viewer may NOT be quoted from. Computed here, passed into the
    // SQL, so the quoting rule is a property of the query rather than of
    // whatever a caller remembered to check.
    opts.canOpen ? [] : page.filter((s) => isGated(s.row.folderId)).map((s) => s.row.id),
  );

  return {
    total: scored.length,
    hits: page.map((s) => ({
      fileId: s.row.id,
      title: s.row.title,
      // 🛑 `#page=N` IS A REAL AFFORDANCE, not decoration: this address opens in
      // the browser's own PDF viewer, which honours the fragment. Handing
      // somebody page 1 of a 48-page magazine and telling them it mentions what
      // they asked about is most of the way to not answering.
      url: s.matched ? `${documentUrl(s.row.id)}#page=${s.matched.page}` : documentUrl(s.row.id),
      pageCount: s.row.pageCount,
      page: s.matched?.page ?? null,
      membersOnly: isGated(s.row.folderId),
      snippet: snippets.get(s.row.id) ?? [],
    })),
  };
}

/**
 * Extracts for the issues on this page, highlighted around the match.
 *
 * 🛑 THE WITHHOLDING IS DONE IN SQL, not by skipping the call. `gatedIds` names
 * the issues this viewer may not read, and their document is the empty string
 * before `ts_headline` ever sees it — so there is no ordering of the code, and
 * no future caller, that can get a fragment of a members-only magazine out of
 * this function. `ts_headline` over '' returns '', which carries no highlight
 * and is dropped below, leaving the row with its title, its page count and its
 * "Paid content" tag and nothing more.
 *
 * 🛑 AND IT QUOTES FROM ONE PAGE, which is the reason the table is per page.
 * Over whole issues this costs over a tenth of a second for five results:
 * `ts_headline` re-tokenises whatever document it is handed, and an issue is
 * ~150 KB. One page is ~4 KB.
 *
 * The same sentinel-and-split machinery as the article search — private-use
 * codepoints rather than `<b>`, so the page renders `<mark>` as an element and
 * never puts a database string through `set:html`. See `lib/journal-search.ts`.
 */
async function snippetsFor(
  wanted: { fileId: string; page: number }[],
  q: string,
  gatedIds: string[],
): Promise<Map<string, SnippetPart[]>> {
  const out = new Map<string, SnippetPart[]>();
  if (wanted.length === 0) return out;
  // 🛑 `inArray`, NOT `= any(${array})`. Drizzle's sql template SPREADS a JS
  // array into one parameter per element, so an empty gated list renders
  // `= any(::uuid[])` — a syntax error, and one that only appears for the
  // viewer who is ALLOWED to read (the case with nothing to withhold), which is
  // the half a careless test would not run.
  const document =
    gatedIds.length === 0
      ? sql`${hcIssuePage.text}`
      : sql`case when ${inArray(hcIssuePage.siteFileId, gatedIds)} then '' else ${hcIssuePage.text} end`;
  // One (issue, page) pair per row. Built as an OR of equality pairs rather than
  // two INs, which would fetch page 14 of every issue in the list.
  const pairs = sql.join(
    wanted.map((w) => sql`(${hcIssuePage.siteFileId} = ${w.fileId} and ${hcIssuePage.pageNumber} = ${w.page})`),
    sql` or `,
  );
  const rows = await db.execute<{ id: string; headline: string }>(sql`
    select ${hcIssuePage.siteFileId} as id,
           ts_headline('english', ${document}, websearch_to_tsquery('english', ${q}), ${HEADLINE_OPTIONS}) as headline
    from ${hcIssuePage}
    where ${pairs}
  `);
  for (const r of rows) {
    const parts = splitHighlights(stripEmailAddresses((r.headline ?? "").replace(/\s+/g, " ").trim()));
    if (parts.some((p) => p.hit)) out.set(r.id, parts);
  }
  return out;
}
