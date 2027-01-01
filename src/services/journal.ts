import { and, asc, count, desc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";

import { initialsOf, splitAuthorName } from "../lib/author-name.js";
import { UUID_RE } from "../lib/ids.js";
import { isRetiredArticleSlug } from "../lib/joint-reviews.js";
import { roleCan } from "../lib/capabilities.js";
import { normaliseOrcid } from "../lib/orcid.js";
import { JOURNAL_TITLE } from "../lib/org.js";
import { slugify as sharedSlugify } from "../lib/slug.js";
import { sanitizeArticleHtml } from "../lib/html-sanitize.js";
import { isBookReviewSection } from "../lib/journal-sections.js";
import { issueName } from "../lib/issue-name.js";
import { isOjsBornIssue } from "../lib/journal-doi.js";
import { authorHaystack, HEADLINE_OPTIONS, matchesAuthor, splitHighlights, type SnippetPart } from "../lib/journal-search.js";
import { db } from "../db/client.js";
import { articleAuthors, articleGalleys, contributions, journalArticles, journalAuthors, journalIssueCalls, journalIssueEditors, journalIssues, journalSections, members, relatedArticles, sitePageRedirects, sitePages } from "../db/schema/index.js";
import { liveAuthorKey } from "../lib/journal-authors.js";
import { closeEarlierCheckout, createContributionCheckout, isStripeConfigured } from "./stripe.js";
import { deleteObject } from "./storage.js";
import { listGalleys, type Galley } from "./galleys.js";
import { getDefaultArticleAccess, getJournalPrices } from "./settings.js";
import { londonDayKey, londonLocalToUtc, monthYearKey } from "../lib/format.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { moduleOn } from "../lib/modules.js";
import { isCurrentMember } from "./membership-check.js";
import { withUniqueRetry } from "./db-retry.js";
import { bylineName, replaceByline } from "./article-byline.js";
import { listedInDirectory } from "./directory.js";
import { adminReference, readReferences } from "./journal-citation-fields.js";

// Public journal service — issues, articles, authors and citations for the
// folded-in journal (D4), called in-process during SSR. Access is open or
// paywall (paywall = included for members, pay/join for non-members), decided
// by `hasReadAccess`. References and the citation export stay open.

export type IssueSummary = {
  id: string;
  slug: string;
  volume: number | null;
  number: number | null;
  title: string;
  /** Free-text issue editors (e.g. "Jane Doe, John Smith"); null when unset. */
  editors?: string | null;
  /** Editors with their directory link (slug) where they're an opted-in member. */
  editorsLinked?: { name: string; slug: string | null }[];
  publishedAt: Date | null;
  articleCount: number;
  /** Set when a real cover exists in storage (serve via /api/journal/issues/<id>/cover). */
  coverImageKey: string | null;
  coverImageAlt: string | null;
  /** Set when a full-issue PDF exists in storage (member-gated download). */
  pdfFileKey: string | null;
  /** Single-issue purchase price (pence) — the flat global price from Settings → Journal; no per-issue override. */
  pricePennies: number;
};

export type TocEntry = { slug: string; title: string; byline: string; access: "open" | "paywall"; section: string | null };

export type ReviewedWork = { title: string; authors: string | null; publisher: string | null; year: number | null; isbn: string | null };

export type ArticleView = {
  id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  /** Editorial section title (Editorial / Articles / Book Reviews…). */
  section: string | null;
  /** For book reviews: the work under review ("Review of: …"). */
  reviewedWork: ReviewedWork | null;
  abstract: string | null;
  bodyHtml: string | null;
  doi: string | null;
  access: "open" | "paywall";
  pricePennies: number | null;
  publishedAt: Date | null;
  /** Printed page range (migration 0127). Null where none is recorded — six of
   *  the back catalogue have no usable range and never will. */
  firstPage: number | null;
  lastPage: number | null;
  issue: { id: string; slug: string; volume: number | null; number: number | null; title: string; pricePennies: number; articleCount: number } | null;
  authors: { name: string; affiliation: string | null; orcid: string | null }[];
  references: { text: string; doi: string | null; html: string; kind: string | null; placed: boolean }[];
  galleys: Galley[];
  citation: string;
  moreByAuthor: { slug: string; title: string; ref: string }[];
  related: { slug: string; title: string; ref: string }[];
};

// "Tarsha, A. A." — the family name and the initials of the given names; a
// single-word name ("ChatGPT") is the family name alone.
const citeName = (name: string) => {
  const { given, family, suffix } = splitAuthorName(name);
  const cited = given ? `${family}, ${initialsOf(given)}` : family;
  return suffix ? `${cited}, ${suffix}` : cited;
};
/** "Adesina, O." · "Adesina, O., & Bardwell, J." (APA-style author list). */
export function authorList(names: string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return citeName(names[0]!);
  return `${names.slice(0, -1).map(citeName).join(", ")}, & ${citeName(names[names.length - 1]!)}`;
}

/**
 * The year the archive starts — the earliest published issue.
 *
 * Derived, never typed: a year the reader can check against the archive itself
 * beats a span that has to be recalculated every January.
 *
 * Null when there are no issues, so a caller can leave the sentence out rather
 * than print a year of 0.
 */
export async function archiveStartYear(): Promise<number | null> {
  const [row] = await db
    .select({ earliest: sql<Date | null>`min(${journalIssues.publishedAt})` })
    .from(journalIssues);
  const d = row?.earliest ? new Date(row.earliest) : null;
  return d && !Number.isNaN(d.getTime()) ? d.getUTCFullYear() : null;
}

/**
 * An article is public once its own date has passed — the article-level half of
 * the same rule `listIssues` applies to issues.
 *
 * 🛑 `isNotNull(publishedAt)` IS NOT THIS. A future date is not null, so it
 * would leave a scheduled issue's articles fully public (the sitemap, the
 * archive, OAI-PMH and the article body) while the issue 404s at its own URL.
 * That is the ordinary path, not a mis-edit: `journal-import.ts` stamps the
 * issue's own date onto every article in it.
 *
 * A NULL date is a draft (online-first in progress) and stays out, which `lte`
 * gives for free.
 */
export function articleIsPublic() {
  return lte(journalArticles.publishedAt, new Date());
}

export async function listIssues(): Promise<IssueSummary[]> {
  const rows = await db
    .select({
      id: journalIssues.id,
      slug: journalIssues.slug,
      volume: journalIssues.volume,
      number: journalIssues.number,
      title: journalIssues.title,
      publishedAt: journalIssues.publishedAt,
      coverImageKey: journalIssues.coverImageKey,
      coverImageAlt: journalIssues.coverImageAlt,
      pdfFileKey: journalIssues.pdfFileKey,
      articleCount: count(journalArticles.id),
    })
    .from(journalIssues)
    // Its published articles only, as the issue page's contents (`getIssueWithToc`):
    // "N articles" on the list matches the page it opens.
    .leftJoin(journalArticles, and(eq(journalArticles.issueId, journalIssues.id), articleIsPublic()))
    // Published only, same rule the article TOC query already applies below. An
    // issue dated in the future is scheduled, not out: it must not appear in any
    // public listing, and — because callers take issues[0] as "the current
    // issue" — it must not be able to become the journal landing's TOC. `lte`
    // drops a NULL publishedAt too, which is the draft case.
    .where(lte(journalIssues.publishedAt, new Date()))
    .groupBy(journalIssues.id)
    .orderBy(desc(journalIssues.publishedAt));
  const { issuePricePennies } = await getJournalPrices();
  return rows.map((r) => ({
    ...r,
    title: r.title ?? "",
    articleCount: Number(r.articleCount),
    pricePennies: issuePricePennies,
  }));
}

/** Published issues only, unless the reader is journal staff, the rule
 *  `getIssueWithToc` applies to the issue page. */
const issueVisibleTo = (actor: Actor) => (roleCan(actor, "journal", "read") ? undefined : lte(journalIssues.publishedAt, new Date()));
export const isPast = (d: Date | null): boolean => d != null && d <= new Date();

/** Cover image storage key + alt for a published issue (covers aren't gated). */
export async function getIssueCover(issueId: string, actor: Actor): Promise<{ key: string; alt: string | null; published: boolean } | null> {
  if (!UUID_RE.test(issueId)) return null;
  const [row] = await db
    .select({ key: journalIssues.coverImageKey, alt: journalIssues.coverImageAlt, publishedAt: journalIssues.publishedAt })
    .from(journalIssues)
    .where(and(eq(journalIssues.id, issueId), issueVisibleTo(actor)))
    .limit(1);
  return row?.key ? { key: row.key, alt: row.alt, published: isPast(row.publishedAt) } : null;
}

/** Full-issue PDF storage key + a download filename. Caller gates on membership
 *  (the bundle contains paywalled articles). */
export async function getIssuePdf(issueId: string, actor: Actor): Promise<{ key: string; slug: string; filename: string; published: boolean } | null> {
  if (!UUID_RE.test(issueId)) return null;
  const [row] = await db
    .select({ key: journalIssues.pdfFileKey, volume: journalIssues.volume, number: journalIssues.number, slug: journalIssues.slug, publishedAt: journalIssues.publishedAt })
    .from(journalIssues)
    .where(and(eq(journalIssues.id, issueId), issueVisibleTo(actor)))
    .limit(1);
  return row?.key ? { key: row.key, slug: row.slug, filename: `existential-analysis-${row.volume ?? "x"}-${row.number ?? "x"}.pdf`, published: isPast(row.publishedAt) } : null;
}

/** Issue (by slug) plus its table of contents, in editorial order. */
export async function getIssueWithToc(slug: string): Promise<{ issue: IssueSummary; toc: TocEntry[] } | null> {
  const [issue] = await db
    .select()
    .from(journalIssues)
    // Published only — otherwise an issue kept out of every listing is still
    // served to anyone who has, or guesses, its URL.
    .where(and(eq(journalIssues.slug, slug), lte(journalIssues.publishedAt, new Date())))
    .limit(1);
  if (!issue) return null;
  // TOC in editorial order: section running order first (unsectioned last —
  // Postgres sorts NULLs last on ASC), then the order the journal admin dragged
  // the articles into, then insertion order for anything never placed (NULLs
  // last again, so a new article lands at the end of its section).
  const arts = await db
    .select({
      id: journalArticles.id,
      slug: journalArticles.slug,
      title: journalArticles.title,
      access: journalArticles.access,
      section: journalSections.title,
    })
    .from(journalArticles)
    .leftJoin(journalSections, eq(journalSections.id, journalArticles.sectionId))
    // Published only — drafts (null date) and scheduled articles both stay off.
    .where(and(eq(journalArticles.issueId, issue.id), articleIsPublic()))
    .orderBy(asc(journalSections.position), asc(journalArticles.tocPosition), asc(journalArticles.createdAt));
  const bylines = await bylinesFor(arts.map((a) => a.id));
  const { issuePricePennies } = await getJournalPrices();
  // Linked editors: name + directory slug where the editor is listed in the directory.
  const editorRows = await db
    .select({ name: journalIssueEditors.name, slug: members.slug, listed: sql<boolean>`(${listedInDirectory()})` })
    .from(journalIssueEditors)
    .leftJoin(members, eq(members.id, journalIssueEditors.memberId))
    .where(eq(journalIssueEditors.issueId, issue.id))
    .orderBy(asc(journalIssueEditors.position));
  const editorsLinked = editorRows.map((e) => ({ name: e.name, slug: e.listed ? e.slug : null }));
  return {
    issue: {
      id: issue.id,
      slug: issue.slug,
      volume: issue.volume,
      number: issue.number,
      title: issue.title ?? "",
      editors: issue.editors ?? null,
      editorsLinked,
      publishedAt: issue.publishedAt,
      coverImageKey: issue.coverImageKey,
      coverImageAlt: issue.coverImageAlt,
      pdfFileKey: issue.pdfFileKey,
      pricePennies: issuePricePennies,
      articleCount: arts.length,
    },
    toc: arts.map((a) => ({ slug: a.slug, title: a.title, access: a.access, byline: bylines.get(a.id) ?? "", section: a.section })),
  };
}

/** Published articles with their publish date — the sitemap's source for
 *  per-URL <lastmod>. (Articles have no updatedAt; publishedAt is the signal.) */
export async function listPublishedArticleRefs(): Promise<{ slug: string; publishedAt: Date | null }[]> {
  return db
    .select({ slug: journalArticles.slug, publishedAt: journalArticles.publishedAt })
    .from(journalArticles)
    .where(articleIsPublic());
}

export type ArticleHit = {
  slug: string;
  title: string;
  byline: string;
  ref: string;
  access: "open" | "paywall";
  /** Matched-text extract, split into plain and highlighted runs. Empty when
   *  there is no query, or when nothing quotable is available for this row —
   *  see `snippetsFor` for the access rule that decides which. */
  snippet: SnippetPart[];
};

// Map of articleId → byline ("Adesina, O.") for a set of articles, in author order.
async function bylinesFor(articleIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (articleIds.length === 0) return out;
  const rows = await db
    .select({ articleId: articleAuthors.articleId, name: bylineName, position: articleAuthors.position })
    .from(articleAuthors)
    .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
    .where(inArray(articleAuthors.articleId, articleIds))
    .orderBy(asc(articleAuthors.position));
  const byArticle = new Map<string, string[]>();
  for (const r of rows) {
    (byArticle.get(r.articleId) ?? byArticle.set(r.articleId, []).get(r.articleId)!).push(r.name);
  }
  for (const [id, names] of byArticle) out.set(id, authorList(names));
  return out;
}

// ── Faceted archive search ───────────────────────────────────────────────
// Mirrors the directory's faceting: load the published-article population once
// and search / filter / count / paginate in memory, so facet counts are exact
// (~1,400 articles — fine to hold per request). Each facet group's counts are
// tallied over the population filtered by every OTHER group (OR within a group),
// previewing the effect of ALSO ticking each option — eBay-style.

export type Facet = { value: string; count: number; selected: boolean };
export type JournalFacets = { section: Facet[]; decade: Facet[]; access: Facet[] };
export type FacetedQuery = {
  q?: string;
  sections?: string[];
  decades?: string[];
  /** Article access values: "open" | "paywall". */
  access?: string[];
  limit?: number;
  offset?: number;
  /** May THIS viewer read paywalled articles? Decides whether a result's extract
   *  may be quoted from the body or only from the (public) abstract. Defaults to
   *  false, so a caller that forgets it under-shares rather than leaks. */
  canReadPaywalled?: boolean;
};

type ArtRow = {
  id: string;
  slug: string;
  title: string;
  access: "open" | "paywall";
  ref: string;
  decade: string;
  section: string | null;
  byline: string;
  /** Author names + the printed byline, lowercased. NOT the title or abstract:
   *  those are matched in Postgres against `search_tsv`, where the stemmer
   *  distinguishes "shame" from "ashamed" and a substring test cannot. */
  authors: string;
};

const decadeOf = (d: Date): string => `${Math.floor(d.getUTCFullYear() / 10) * 10}s`;

/** Load every published article with its section, issue ref and author names —
 *  the population the faceted search runs over in memory. */
async function loadArticlePopulation(): Promise<ArtRow[]> {
  const rows = await db
    .select({
      id: journalArticles.id,
      slug: journalArticles.slug,
      title: journalArticles.title,
      access: journalArticles.access,
      publishedAt: journalArticles.publishedAt,
      section: journalSections.title,
      volume: journalIssues.volume,
      number: journalIssues.number,
    })
    .from(journalArticles)
    .leftJoin(journalSections, eq(journalSections.id, journalArticles.sectionId))
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(articleIsPublic())
    .orderBy(desc(journalArticles.publishedAt));
  const authorRows = await db
    .select({ articleId: articleAuthors.articleId, name: bylineName, current: journalAuthors.name })
    .from(articleAuthors)
    .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
    .orderBy(asc(articleAuthors.position));
  const names = new Map<string, string[]>();
  // The current name too, so an article printed under an earlier name is found
  // by either.
  const currentNames = new Map<string, string[]>();
  for (const r of authorRows) {
    (names.get(r.articleId) ?? names.set(r.articleId, []).get(r.articleId)!).push(r.name);
    if (r.current !== r.name) (currentNames.get(r.articleId) ?? currentNames.set(r.articleId, []).get(r.articleId)!).push(r.current);
  }
  return rows.map((r) => {
    const ns = names.get(r.id) ?? [];
    const byline = authorList(ns);
    // publishedAt is non-null here (filtered above); assert for decadeOf.
    return {
      id: r.id,
      slug: r.slug,
      title: r.title,
      access: r.access,
      ref: issueName(r),
      decade: decadeOf(r.publishedAt as Date),
      section: r.section,
      byline,
      authors: authorHaystack([...ns, ...(currentNames.get(r.id) ?? [])], byline),
    };
  });
}

/**
 * Article ids matching `q` in the full text, with their relevance rank.
 *
 * 🛑 THE TEXT NEVER LEAVES POSTGRES. The population above is loaded on every
 * request; adding `body_html` to it would move ~31 MB of article text into this
 * process to run a string test that the GIN index does in a few milliseconds.
 *
 * `websearch_to_tsquery` rather than `plainto_` or `to_tsquery`: it ANDs bare
 * words (so two words narrow instead of failing), honours "quoted phrases",
 * understands `-term` and `or`, and — the reason it is the only safe choice for
 * a public box — never raises a syntax error on whatever a reader types.
 */
async function fullTextRanks(q: string): Promise<Map<string, number>> {
  const rows = await db.execute<{ id: string; rank: number }>(sql`
    select ${journalArticles.id} as id, ts_rank_cd(${journalArticles.searchTsv}, query, 32) as rank
    from ${journalArticles}, websearch_to_tsquery('english', ${q}) query
    where ${journalArticles.searchTsv} @@ query and ${articleIsPublic()}
  `);
  return new Map(rows.map((r) => [r.id, Number(r.rank)]));
}

/**
 * Extracts for the articles ON THIS PAGE, highlighted around the match.
 *
 * 🛑 THE ACCESS RULE IS THE POINT OF THIS FUNCTION. A snippet drawn from
 * `body_html` is a fragment of the article, and for a paywalled article that
 * fragment is exactly what the paywall exists to withhold — so anyone able to
 * type in the search box could read the archive 30 words at a time. A paywalled
 * body is therefore quoted only to a reader who may read it; for anyone else it
 * is the empty string before `ts_headline` sees it.
 *
 * Every row has two candidate extracts: its body, under that rule, and its
 * ABSTRACT, which the article page already publishes to everyone ("The abstract
 * and references are open to everyone"). The body wins when it holds the match;
 * the abstract answers when it does not. So the abstract is a floor every
 * reader shares: an article found through its abstract is quoted from it,
 * signed in or out, and a member never sees less than a guest.
 *
 * MATCHING is not gated and must not be: finding a paywalled article by
 * something it says is correct, and is what OJS does. Only the quoting is.
 *
 * `canReadPaywalled` is one boolean for the whole request rather than a
 * per-article check, so a member who bought a single article gets an
 * abstract-only extract for it. That is a snippet they don't see, not a snippet
 * they shouldn't — the conservative direction.
 */
async function snippetsFor(ids: string[], q: string, canReadPaywalled: boolean): Promise<Map<string, SnippetPart[]>> {
  const out = new Map<string, SnippetPart[]>();
  if (ids.length === 0 || !q) return out;
  // The access rule is built into the SQL rather than passed as a boolean
  // parameter, so a reader who may not see bodies cannot have one quoted at
  // them by any value arriving at runtime.
  const bodyText = sql`regexp_replace(coalesce(${journalArticles.bodyHtml}, ''), '<[^>]*>', ' ', 'g')`;
  const body = canReadPaywalled ? bodyText : sql`case when ${journalArticles.access} = 'open' then ${bodyText} else '' end`;
  const rows = await db.execute<{ id: string; body: string | null; abstract: string | null }>(sql`
    select ${journalArticles.id} as id,
           ts_headline('english', ${body}, query, ${HEADLINE_OPTIONS}) as body,
           ts_headline('english', coalesce(${journalArticles.abstract}, ''), query, ${HEADLINE_OPTIONS}) as abstract
    from ${journalArticles}, websearch_to_tsquery('english', ${q}) query
    where ${inArray(journalArticles.id, ids)}
  `);
  const highlighted = (headline: string | null): SnippetPart[] | null => {
    const parts = splitHighlights((headline ?? "").replace(/\s+/g, " ").trim());
    return parts.some((p) => p.hit) ? parts : null;
  };
  for (const r of rows) {
    const parts = highlighted(r.body) ?? highlighted(r.abstract);
    if (parts) out.set(r.id, parts);
  }
  return out;
}

/** Faceted archive search: a title/abstract/author match plus Type (section),
 *  Decade and Access facets, each with dynamic counts. Returns the page of hits,
 *  the total, and the three facet groups. */
export async function searchArticlesFaceted(
  f: FacetedQuery = {},
): Promise<{ entries: ArticleHit[]; total: number; facets: JournalFacets }> {
  const limit = f.limit ?? 25;
  const offset = f.offset ?? 0;
  const q = (f.q ?? "").trim();
  const sections = f.sections ?? [];
  const decades = f.decades ?? [];
  const access = f.access ?? [];

  const [pop, ranks] = await Promise.all([loadArticlePopulation(), q ? fullTextRanks(q) : Promise.resolve(new Map<string, number>())]);

  // An article matches on its own text (Postgres, ranked) OR on its authors (in
  // memory, over names the page already loaded). Two matchers, one predicate —
  // so the facet tallies below count exactly what the results list shows.
  const okQ = (a: ArtRow) => !q || ranks.has(a.id) || matchesAuthor(a.authors, q);
  const okSection = (a: ArtRow) => sections.length === 0 || (a.section != null && sections.includes(a.section));
  const okDecade = (a: ArtRow) => decades.length === 0 || decades.includes(a.decade);
  const okAccess = (a: ArtRow) => access.length === 0 || access.includes(a.access);

  const filtered = pop.filter((a) => okQ(a) && okSection(a) && okDecade(a) && okAccess(a));

  // Best first, and only when there is something to be best AT — with no query
  // the archive stays newest-first, which is what a browser of it expects.
  //
  // An author match outranks every text match (AUTHOR_RANK is above the 0–1
  // ts_rank_cd/32 produces): type a name and you get that person's own articles
  // before the hundreds that merely cite them. `sort` is stable and `pop` is
  // already published_at DESC, so equal ranks stay newest-first for free.
  if (q) {
    const AUTHOR_RANK = 1;
    const score = (a: ArtRow) => (ranks.get(a.id) ?? 0) + (matchesAuthor(a.authors, q) ? AUTHOR_RANK : 0);
    filtered.sort((x, y) => score(y) - score(x));
  }

  // Stable option orders over the FULL population: sections by frequency then A→Z,
  // decades newest first (as All issues lists them, and as the archive reads),
  // access fixed (only those present).
  const sectionCounts = new Map<string, number>();
  for (const a of pop) if (a.section) sectionCounts.set(a.section, (sectionCounts.get(a.section) ?? 0) + 1);
  const sectionValues = [...sectionCounts.keys()].sort((x, y) => (sectionCounts.get(y)! - sectionCounts.get(x)!) || x.localeCompare(y));
  const decadeValues = [...new Set(pop.map((a) => a.decade))].sort().reverse();
  const accessValues = ["open", "paywall"].filter((v) => pop.some((a) => a.access === v));

  const tally = (subset: ArtRow[], values: string[], get: (a: ArtRow) => string | null, selected: string[]): Facet[] =>
    values.map((value) => ({ value, count: subset.filter((a) => get(a) === value).length, selected: selected.includes(value) }));

  const facets: JournalFacets = {
    section: tally(pop.filter((a) => okQ(a) && okDecade(a) && okAccess(a)), sectionValues, (a) => a.section, sections),
    decade: tally(pop.filter((a) => okQ(a) && okSection(a) && okAccess(a)), decadeValues, (a) => a.decade, decades),
    access: tally(pop.filter((a) => okQ(a) && okSection(a) && okDecade(a)), accessValues, (a) => a.access, access),
  };

  const page = filtered.slice(offset, offset + limit);
  // Snippets for this page only — 25 articles, not 1,422.
  const snippets = await snippetsFor(page.map((a) => a.id), q, f.canReadPaywalled ?? false);
  const entries: ArticleHit[] = page.map((a) => ({
    slug: a.slug,
    title: a.title,
    access: a.access,
    ref: a.ref,
    byline: a.byline,
    snippet: snippets.get(a.id) ?? [],
  }));
  return { entries, total: filtered.length, facets };
}

// ── Admin ────────────────────────────────────────────────────────────────

export type AdminArticle = {
  id: string;
  slug: string;
  title: string;
  byline: string;
  issueRef: string;
  access: "open" | "paywall";
  doi: string | null;
  published: string;
};

/** All articles for the staff app, newest first. Admin/Exco only. */
export async function listArticlesForAdmin(actor: Actor): Promise<AdminArticle[]> {
  assertSection(actor, "journal", "read");
  const rows = await db
    .select({
      id: journalArticles.id,
      slug: journalArticles.slug,
      title: journalArticles.title,
      access: journalArticles.access,
      doi: journalArticles.doi,
      issueId: journalArticles.issueId,
      volume: journalIssues.volume,
      number: journalIssues.number,
      publishedAt: journalArticles.publishedAt,
    })
    .from(journalArticles)
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    // 🛑 TIE-BROKEN, or the list re-orders itself under the reader. Every
    // article in an issue shares that issue's published date, so
    // `published_at desc` alone leaves Postgres free to return them in heap
    // order, and an UPDATE rewrites a row to the end of the heap: editing one
    // article would move it, and a bulk selection made against one render
    // would act on a different set after the next. createdAt is the issue's
    // running order; id is the last resort, because rows inserted in one
    // transaction share createdAt (Postgres now() is transaction time).
    .orderBy(desc(journalArticles.publishedAt), asc(journalArticles.createdAt), asc(journalArticles.id));
  const bylines = await bylinesFor(rows.map((r) => r.id));
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    title: r.title,
    byline: bylines.get(r.id) ?? "",
    // No issue → "Unassigned": a clean label and its own facet option.
    issueRef: r.issueId == null ? "Unassigned" : issueName(r),
    access: r.access,
    doi: r.doi,
    published: r.publishedAt
      ? monthYearKey(r.publishedAt.toISOString().slice(0, 10))
      : "",
  }));
}

export type AdminIssue = { id: string; slug: string; volume: number | null; number: number | null; title: string; published: string; articleCount: number };

/** Issues for the staff app (and the article editor's issue dropdown). */
export async function listIssuesForAdmin(actor: Actor): Promise<AdminIssue[]> {
  assertSection(actor, "journal", "read");
  const rows = await db
    .select({
      id: journalIssues.id,
      slug: journalIssues.slug,
      volume: journalIssues.volume,
      number: journalIssues.number,
      title: journalIssues.title,
      publishedAt: journalIssues.publishedAt,
      articleCount: count(journalArticles.id),
    })
    .from(journalIssues)
    .leftJoin(journalArticles, eq(journalArticles.issueId, journalIssues.id))
    .groupBy(journalIssues.id)
    .orderBy(desc(journalIssues.publishedAt));
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    volume: r.volume,
    number: r.number,
    title: r.title ?? "",
    articleCount: Number(r.articleCount),
    published: r.publishedAt ? r.publishedAt.toISOString().slice(0, 10) : "",
  }));
}

export type AdminSection = { id: string; title: string; position: number };

/** Editorial sections, in running order (for the editor's section dropdown). */
export async function listSectionsForAdmin(actor: Actor): Promise<AdminSection[]> {
  assertSection(actor, "journal", "read");
  return db
    .select({ id: journalSections.id, title: journalSections.title, position: journalSections.position })
    .from(journalSections)
    .orderBy(asc(journalSections.position));
}

export type AdminAuthor = { id: string; name: string; affiliation: string | null };

// The managed author list lives in services/journal-authors.ts, with the
// register (rename, merge, delete). `AdminAuthorRow` is a superset of
// `AdminAuthor`, so the article editor's picker reads the same response.

export type AdminArticleFull = {
  id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  abstract: string | null;
  bodyHtml: string | null;
  doi: string | null;
  doiStatus: "assigned" | "submitted" | "registered" | "error" | "stale" | null;
  doiError: string | null;
  access: "open" | "paywall";
  publishedDate: string; // yyyy-mm-dd for a date input
  issueId: string | null;
  issueRef: string;
  sectionId: string | null;
  reviewedWorkTitle: string | null;
  reviewedWorkAuthors: string | null;
  reviewedWorkPublisher: string | null;
  reviewedWorkYear: number | null;
  reviewedWorkIsbn: string | null;
  hasPdf: boolean;
  galleys: Galley[];
  /** `printedName` is the name this byline was printed under, when it is not
   *  the author's current name. */
  authors: { id: string; name: string; printedName: string | null }[];
  /** The printed pages, from the galley; null for an article never typeset. */
  firstPage: number | null;
  lastPage: number | null;
  references: ReturnType<typeof adminReference>[];
};

/** A single article with all editable fields, for the admin editor. */
export async function getArticleForAdmin(actor: Actor, id: string): Promise<AdminArticleFull | null> {
  assertSection(actor, "journal", "read");
  if (!UUID_RE.test(id)) return null;
  const [art] = await db.select().from(journalArticles).where(eq(journalArticles.id, id)).limit(1);
  if (!art) return null;
  const issue = art.issueId
    ? (await db.select().from(journalIssues).where(eq(journalIssues.id, art.issueId)).limit(1))[0]
    : undefined;
  const authorRows = await db
    .select({ id: journalAuthors.id, name: journalAuthors.name, printedName: articleAuthors.printedName, position: articleAuthors.position })
    .from(articleAuthors)
    .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
    .where(eq(articleAuthors.articleId, art.id))
    .orderBy(asc(articleAuthors.position));
  return {
    id: art.id,
    slug: art.slug,
    title: art.title,
    subtitle: art.subtitle,
    abstract: art.abstract,
    bodyHtml: art.bodyHtml,
    doi: art.doi,
    doiStatus: art.doiStatus,
    doiError: art.doiError,
    access: art.access,
    publishedDate: art.publishedAt ? art.publishedAt.toISOString().slice(0, 10) : "",
    issueId: art.issueId,
    issueRef: issue ? issueName(issue) : "Unassigned",
    sectionId: art.sectionId,
    reviewedWorkTitle: art.reviewedWorkTitle,
    reviewedWorkAuthors: art.reviewedWorkAuthors,
    reviewedWorkPublisher: art.reviewedWorkPublisher,
    reviewedWorkYear: art.reviewedWorkYear,
    reviewedWorkIsbn: art.reviewedWorkIsbn,
    hasPdf: Boolean(art.pdfPath),
    galleys: await listGalleys(art.id),
    authors: authorRows.map((a) => ({ id: a.id, name: a.name, printedName: a.printedName })),
    firstPage: art.firstPage,
    lastPage: art.lastPage,
    references: (await readReferences(db, art.id)).map(adminReference),
  };
}

// Re-exported for archive-checker; the canonical home is lib/ids.
export { UUID_RE };
const slugify = (s: string) => sharedSlugify(s, "untitled");

/**
 * Is `/journal/<slug>` already somebody's, for a NEW article's slug?
 *
 * 🛑 AN ARTICLE AND A PAGE SHARE `/journal/<one part>` (lib/site-routes.ts,
 * SHARED_PREFIXES), because the Journal's own pages have addresses that follow
 * the menu. An article minted at a page's address would take it over, because
 * the article route looks for an article first, so a page's address counts as
 * taken — and so does an address a page still forwards from, or the Redirects
 * screen would go on listing a redirect the article had silently replaced. The
 * trigger on `journal_articles` refuses the page half of this for any writer
 * that does not come through here
 * (`_journal_pages_and_articles_share_addresses.sql`).
 *
 * `exceptId` is the article being re-slugged, which does not clash with itself.
 */
export async function journalSlugTaken(slug: string, exceptId?: string): Promise<boolean> {
  const address = `journal/${slug}`;
  const [article] = await db
    .select({ id: journalArticles.id })
    .from(journalArticles)
    .where(exceptId ? and(eq(journalArticles.slug, slug), ne(journalArticles.id, exceptId)) : eq(journalArticles.slug, slug))
    .limit(1);
  if (article) return true;
  // A retired joint review's slug 301s to the kept review (lib/joint-reviews.ts).
  if (isRetiredArticleSlug(slug)) return true;
  const [page] = await db.select({ id: sitePages.id }).from(sitePages).where(eq(sitePages.slug, address)).limit(1);
  if (page) return true;
  const [redirect] = await db.select({ id: sitePageRedirects.id }).from(sitePageRedirects).where(eq(sitePageRedirects.fromSlug, address)).limit(1);
  return !!redirect;
}

// Ensure a slug is unique within a table by appending -2, -3… as needed.
export async function uniqueSlug(base: string, taken: (s: string) => Promise<boolean>): Promise<string> {
  let slug = base;
  for (let n = 2; await taken(slug); n++) slug = `${base}-${n}`;
  return slug;
}

export type ArticleUpdate = {
  title?: string;
  subtitle?: string | null;
  abstract?: string | null;
  bodyHtml?: string | null;
  access?: "open" | "paywall";
  publishedDate?: string;
  issueId?: string | null;
  sectionId?: string | null;
  reviewedWorkTitle?: string | null;
  reviewedWorkAuthors?: string | null;
  reviewedWorkPublisher?: string | null;
  reviewedWorkYear?: number | null;
  reviewedWorkIsbn?: string | null;
  authorIds?: string[];
  /** With `authorIds`: the printed name of each byline it names, by author id
   *  (null or "" clears it). A byline it leaves out keeps the one it has. */
  printedNames?: Record<string, string | null>;
};

/** Update an article's fields, issue assignment and author list. Admin/Exco only. */
export async function updateArticle(actor: Actor, id: string, input: ArticleUpdate): Promise<AdminArticleFull | null> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(id)) return null;
  const [existing] = await db.select({ id: journalArticles.id }).from(journalArticles).where(eq(journalArticles.id, id)).limit(1);
  if (!existing) return null;

  const patch: Record<string, unknown> = {};
  if (input.title != null) patch.title = input.title.trim();
  if (input.subtitle !== undefined) patch.subtitle = input.subtitle?.trim() || null;
  if (input.abstract !== undefined) patch.abstract = input.abstract?.trim() || null;
  if (input.bodyHtml !== undefined) patch.bodyHtml = sanitizeArticleHtml(input.bodyHtml); // allowlist on write — the column is a set:html sink
  // 🛑 NO TYPED DOI: Harbour mints it (services/doi.ts) and the screen shows
  // it read only, since the save deposits it with Crossref, which keeps it.
  if (input.access === "open" || input.access === "paywall") patch.access = input.access;
  if (input.publishedDate !== undefined) patch.publishedAt = input.publishedDate ? new Date(`${input.publishedDate}T00:00:00Z`) : null;
  if (input.issueId !== undefined) patch.issueId = input.issueId || null;
  if (input.sectionId !== undefined) patch.sectionId = input.sectionId || null;
  if (input.reviewedWorkTitle !== undefined) patch.reviewedWorkTitle = input.reviewedWorkTitle?.trim() || null;
  if (input.reviewedWorkAuthors !== undefined) patch.reviewedWorkAuthors = input.reviewedWorkAuthors?.trim() || null;
  if (input.reviewedWorkPublisher !== undefined) patch.reviewedWorkPublisher = input.reviewedWorkPublisher?.trim() || null;
  if (input.reviewedWorkYear !== undefined) patch.reviewedWorkYear = input.reviewedWorkYear != null && Number.isFinite(input.reviewedWorkYear) ? Math.round(input.reviewedWorkYear) : null;
  if (input.reviewedWorkIsbn !== undefined) patch.reviewedWorkIsbn = input.reviewedWorkIsbn?.trim() || null;

  // Fields + the byline replace are one unit: a crash mid-replace must not
  // strip an article's authors and leave it bylineless.
  await db.transaction(async (tx) => {
    if (Object.keys(patch).length > 0) await tx.update(journalArticles).set(patch).where(eq(journalArticles.id, id));
    if (input.authorIds) await replaceByline(tx, id, input.authorIds, input.printedNames);
  });

  return getArticleForAdmin(actor, id);
}

/**
 * Create a draft article (paywall by default), optionally straight into an
 * issue and section. Returns its id. Admin/Exco only.
 *
 * The issue arguments let an issue be built one article at a time — type the
 * title here, then upload that article's PDF on its own page and the pipeline
 * does the rest. That is the fallback for when the whole-issue PDF cannot be
 * processed, so the chain is not a single point of failure.
 */
export async function createArticle(
  actor: Actor,
  title: string,
  opts: { issueId?: string; sectionId?: string } = {},
): Promise<{ id: string }> {
  assertSection(actor, "journal", "write");
  const base = slugify(title || "new article");
  const access = await getDefaultArticleAccess();
  // Re-mint the slug if a concurrent create takes it first (the slug unique index
  // throws 23505; uniqueSlug's fresh SELECT then skips past the taken value).
  const row = await withUniqueRetry(async () => {
    const slug = await uniqueSlug(base, (s) => journalSlugTaken(s));
    const [r] = await db
      .insert(journalArticles)
      .values({ title: title.trim() || "Untitled", slug, access, issueId: opts.issueId ?? null, sectionId: opts.sectionId ?? null })
      .returning({ id: journalArticles.id });
    return r;
  });
  return { id: row!.id };
}

/** Refused when another issue has this volume and number: "37.1" has to name
 *  one issue, since every lookup by number picks one. */
export async function assertIssueNumberFree(volume: number | null, number: number | null, exceptId: string | null): Promise<void> {
  if (volume == null || number == null) return;
  const [other] = await db
    .select({ id: journalIssues.id })
    .from(journalIssues)
    .where(and(eq(journalIssues.volume, volume), eq(journalIssues.number, number), exceptId ? ne(journalIssues.id, exceptId) : undefined))
    .limit(1);
  if (other) throw new ServiceError("invalid", `There is an issue ${volume}.${number} already.`);
}

/** Create an issue. Admin/Exco only. */
export async function createIssue(
  actor: Actor,
  input: { volume: number; number: number; title: string; publishedDate?: string },
): Promise<AdminIssue> {
  assertSection(actor, "journal", "write");
  await assertIssueNumberFree(input.volume, input.number, null);
  const base = `ea-${input.volume}-${input.number}`;
  const { row, slug } = await withUniqueRetry(async () => {
    const s = await uniqueSlug(base, async (cand) => (await db.select({ id: journalIssues.id }).from(journalIssues).where(eq(journalIssues.slug, cand)).limit(1)).length > 0);
    const [r] = await db
      .insert(journalIssues)
      .values({
        slug: s,
        volume: input.volume,
        number: input.number,
        title: input.title.trim() || null,
        publishedAt: input.publishedDate ? new Date(`${input.publishedDate}T00:00:00Z`) : null,
      })
      .returning({ id: journalIssues.id });
    return { row: r, slug: s };
  });
  return {
    id: row!.id,
    slug,
    volume: input.volume,
    number: input.number,
    title: input.title.trim(),
    articleCount: 0,
    published: input.publishedDate ?? "",
  };
}

export type IssueArticle = {
  id: string;
  title: string;
  doi: string | null;
  doiStatus: string | null;
  access: "open" | "paywall";
  /** Editorial section title, null when the article is not filed under one. */
  section: string | null;
};
export type AdminIssueFull = {
  id: string;
  slug: string;
  volume: number | null;
  number: number | null;
  title: string;
  editors: string;
  publishedDate: string; // yyyy-mm-dd
  /** When copy closes for this issue (yyyy-mm-dd), or "" for not decided.
   *  Setting it is what schedules the issue's calls for contributions —
   *  services/journal-calls.ts. */
  submissionsCloseDate: string;
  /** The issue's OWN Crossref DOI (see services/doi.ts assignIssueOwnDoi). */
  doi: string | null;
  doiStatus: string | null;
  doiError: string | null;
  /** Came from OJS, which mints its own issue DOI — so a blank `doi` above means
   *  "not backfilled yet", not "none exists", and minting one here would
   *  duplicate it. The screen reads this to explain itself rather than offering
   *  a button the service will refuse. See lib/journal-doi.ts isOjsBornIssue. */
  doiMintedInOjs: boolean;
  articles: IssueArticle[];
};

/** One issue with its metadata and the articles assigned to it. Admin/Exco only. */
export async function getIssueForAdmin(actor: Actor, id: string): Promise<AdminIssueFull | null> {
  assertSection(actor, "journal", "read");
  if (!UUID_RE.test(id)) return null;
  const [iss] = await db.select().from(journalIssues).where(eq(journalIssues.id, id)).limit(1);
  if (!iss) return null;
  // Editorial order, exactly as getIssueWithToc builds the public TOC: section
  // running order, then `toc_position`, then insertion order for anything never
  // placed. 🛑 THE TWO QUERIES MUST AGREE — this screen is where the order is
  // set, so a difference between them would be a drag that appears to do
  // nothing on the site. tests/integration/admin-issue-articles pins it.
  const arts = await db
    .select({
      id: journalArticles.id,
      title: journalArticles.title,
      doi: journalArticles.doi,
      doiStatus: journalArticles.doiStatus,
      access: journalArticles.access,
      section: journalSections.title,
    })
    .from(journalArticles)
    .leftJoin(journalSections, eq(journalSections.id, journalArticles.sectionId))
    .where(eq(journalArticles.issueId, id))
    .orderBy(asc(journalSections.position), asc(journalArticles.tocPosition), asc(journalArticles.createdAt));
  return {
    id: iss.id,
    slug: iss.slug,
    volume: iss.volume,
    number: iss.number,
    title: iss.title ?? "",
    editors: iss.editors ?? "",
    publishedDate: iss.publishedAt ? iss.publishedAt.toISOString().slice(0, 10) : "",
    // 🛑 READ BACK IN LONDON, the exact inverse of how it was written. A
    // `.toISOString().slice()` would be right in one half of the year and
    // wrong in the other.
    submissionsCloseDate: iss.submissionsCloseAt ? londonDayKey(iss.submissionsCloseAt) : "",
    doi: iss.doi,
    doiStatus: iss.doiStatus,
    doiError: iss.doiError,
    doiMintedInOjs: isOjsBornIssue(iss.sourceRef),
    articles: arts.map((a) => ({ id: a.id, title: a.title, doi: a.doi, doiStatus: a.doiStatus, access: a.access, section: a.section })),
  };
}

export type IssueUpdate = { volume?: number | null; number?: number | null; title?: string; editors?: string; publishedDate?: string; submissionsCloseDate?: string };

export async function updateIssue(actor: Actor, id: string, input: IssueUpdate): Promise<AdminIssueFull | null> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(id)) return null;
  const [before] = await db.select().from(journalIssues).where(eq(journalIssues.id, id)).limit(1);
  if (before && (input.volume !== undefined || input.number !== undefined)) {
    await assertIssueNumberFree(input.volume !== undefined ? input.volume : before.volume, input.number !== undefined ? input.number : before.number, id);
  }
  const patch: Record<string, unknown> = {};
  if (input.volume !== undefined) patch.volume = input.volume;
  if (input.number !== undefined) patch.number = input.number;
  if (input.title !== undefined) patch.title = input.title.trim() || null;
  if (input.editors !== undefined) patch.editors = input.editors.trim() || null;
  if (input.publishedDate !== undefined) patch.publishedAt = input.publishedDate ? new Date(`${input.publishedDate}T00:00:00Z`) : null;
  // 🛑 END OF DAY IN LONDON, NOT IN UTC, AND THE DIFFERENCE IS A WHOLE DAY IN
  // SUMMER. "Submissions close on 31 March" means copy sent on the 31st is in
  // time, so it is the end of that day — but `T23:59:59Z` is 00:59 the FOLLOWING
  // morning in British Summer Time, which would schedule every email derived
  // from it a day late. Every send time counts back from here.
  if (input.submissionsCloseDate !== undefined) {
    patch.submissionsCloseAt = input.submissionsCloseDate ? londonLocalToUtc(`${input.submissionsCloseDate}T23:59`) : null;
  }
  // 🛑 COPY CLOSES BEFORE THE ISSUE COMES OUT. An issue publishing in 2025
  // whose submissions close in 2027 is a typo, and one that schedules real
  // emails asking people to write for something already published. Checked
  // against the value being SAVED where one is given and the stored one
  // otherwise, so editing either field alone still catches it.
  const nextClose = patch.submissionsCloseAt !== undefined ? (patch.submissionsCloseAt as Date | null) : before?.submissionsCloseAt ?? null;
  const nextPublish = patch.publishedAt !== undefined ? (patch.publishedAt as Date | null) : before?.publishedAt ?? null;
  if (nextClose && nextPublish && nextClose.getTime() >= nextPublish.getTime()) {
    throw new ServiceError("invalid", "Submissions have to close before the issue is published.");
  }
  if (Object.keys(patch).length) await db.update(journalIssues).set(patch).where(eq(journalIssues.id, id));
  // Keep the linked editor projection in sync with the edited text.
  if (input.editors !== undefined) await syncIssueEditors(id, input.editors.trim() || null);
  // The deadline is the anchor for this issue's calls for contributions:
  // setting it creates them, moving it reschedules them, clearing it cancels
  // them. Dynamic import for the same reason `syncEventReminders` is one — it
  // reaches the job runner, and a static edge here would close a cycle.
  if (input.submissionsCloseDate !== undefined) {
    const { syncIssueCalls } = await import("./journal-calls.js");
    await syncIssueCalls(actor, id, before?.submissionsCloseAt ?? null);
  }
  return getIssueForAdmin(actor, id);
}

/**
 * Put an issue's articles in this order — the table of contents, as the journal
 * admin dragged it.
 *
 * REPLACE, not "move one up": the screen sends the whole issue as it should
 * read, the shape `reorderTiers` and `site-nav.ts` both use. A pair of position
 * swaps leaves two articles sharing a number the moment two requests cross, and
 * this number is what the public issue page reads.
 *
 * 🛑 EVERY ARTICLE IN THE ISSUE, EXACTLY ONCE. A partial list is how an article
 * ends up at a position nobody chose — and the admin screen shows drafts that
 * the public TOC filters out, so "the ones I can see" is not the issue.
 *
 * 🛑 IT DOES NOT MOVE ANYTHING BETWEEN SECTIONS. `lib/journal-toc.ts` groups
 * CONSECUTIVE runs of a section, so an order that interleaved two sections would
 * draw the same section heading twice. The admin reorders within a section for
 * that reason; this checks the result rather than trusting it, because the
 * endpoint is reachable without the screen.
 *
 * No audit entry, deliberately. AUDIT_ACTIONS is a short list on purpose (see
 * its own comment) and the running order of a TOC is ordinary editorial work,
 * not a disclosure or a state change somebody would later need to account for.
 */
export async function reorderIssueArticles(actor: Actor, issueId: string, ids: string[]): Promise<AdminIssueFull | null> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(issueId)) return null;

  const held = await db
    .select({ id: journalArticles.id, sectionId: journalArticles.sectionId })
    .from(journalArticles)
    .where(eq(journalArticles.issueId, issueId));
  if (held.length === 0) return getIssueForAdmin(actor, issueId);

  const wanted = new Set(ids);
  if (ids.length !== wanted.size) throw new ServiceError("invalid", "That order names an article twice.");
  if (wanted.size !== held.length || held.some((a) => !wanted.has(a.id))) {
    throw new ServiceError("invalid", "That order is missing an article. Send every article in the issue, in the order it should read.");
  }

  const sectionOf = new Map(held.map((a) => [a.id, a.sectionId] as const));
  const seen = new Set<string>();
  let previous: string | null | undefined;
  for (const id of ids) {
    const section = sectionOf.get(id) ?? null;
    if (section !== previous && seen.has(section ?? "")) {
      throw new ServiceError("invalid", "That order splits a section in two. Articles move within their section.");
    }
    seen.add(section ?? "");
    previous = section;
  }

  await db.transaction(async (tx) => {
    for (const [i, id] of ids.entries()) {
      await tx.update(journalArticles).set({ tocPosition: i + 1 }).where(eq(journalArticles.id, id));
    }
  });
  return getIssueForAdmin(actor, issueId);
}

/** Delete an issue, and its cover and PDF from storage. Its articles are
 *  detached (issueId → null) by the FK, not deleted. */
export async function deleteIssue(actor: Actor, id: string): Promise<boolean> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(id)) return false;
  // Each unsent call is withdrawn as the issue's Calls panel removes one: its
  // campaign off the schedule and filed as withdrawn, so Emails never shows a
  // send nothing will make.
  const unsent = await db.select({ id: journalIssueCalls.id }).from(journalIssueCalls).where(and(eq(journalIssueCalls.issueId, id), isNull(journalIssueCalls.sentAt)));
  if (unsent.length > 0) {
    const { removeIssueCall } = await import("./journal-calls.js");
    for (const c of unsent) await removeIssueCall(actor, c.id);
  }
  const gone = await db.delete(journalIssues).where(eq(journalIssues.id, id)).returning({ cover: journalIssues.coverImageKey, pdf: journalIssues.pdfFileKey });
  if (gone.length === 0) return false;
  // Only after the row is gone, and only a file no other issue names.
  for (const key of [gone[0]!.cover, gone[0]!.pdf]) {
    if (!key) continue;
    const [other] = await db.select({ id: journalIssues.id }).from(journalIssues).where(or(eq(journalIssues.coverImageKey, key), eq(journalIssues.pdfFileKey, key))).limit(1);
    if (!other) await deleteObject(key);
  }
  return true;
}

export type ArticleBulkPatch = { issueId?: string | null; access?: "open" | "paywall"; sectionId?: string | null; publishedDate?: string };

/** Apply one small change (issue / access / section / published date) to many
 *  articles at once — the Journal list's bulk actions. Returns the count
 *  updated. Admin/Journal-admin only. */
export async function bulkUpdateArticles(actor: Actor, ids: string[], patch: ArticleBulkPatch): Promise<number> {
  assertSection(actor, "journal", "write");
  const valid = ids.filter((id) => UUID_RE.test(id));
  if (valid.length === 0) return 0;
  const set: Record<string, unknown> = {};
  if (patch.issueId !== undefined) set.issueId = patch.issueId || null;
  if (patch.access === "open" || patch.access === "paywall") set.access = patch.access;
  if (patch.sectionId !== undefined) set.sectionId = patch.sectionId || null;
  if (patch.publishedDate !== undefined) set.publishedAt = patch.publishedDate ? new Date(`${patch.publishedDate}T00:00:00Z`) : null;
  if (Object.keys(set).length === 0) return 0;
  const rows = await db.update(journalArticles).set(set).where(inArray(journalArticles.id, valid)).returning({ id: journalArticles.id });
  return rows.length;
}

/** Delete articles and their galley files. Admin/Exco only. The DB children
 *  (authors join, citations, related, galley rows) cascade; the galley *files*
 *  in object storage are removed here first. Returns the count deleted. */
export async function deleteArticles(actor: Actor, ids: string[]): Promise<number> {
  assertSection(actor, "journal", "write");
  const valid = ids.filter((id) => UUID_RE.test(id));
  if (valid.length === 0) return 0;
  const keys = await db.select({ key: articleGalleys.fileKey }).from(articleGalleys).where(inArray(articleGalleys.articleId, valid));
  const gone = await db.delete(journalArticles).where(inArray(journalArticles.id, valid)).returning({ id: journalArticles.id });
  if (gone.length === 0) return 0;
  for (const k of keys) await deleteObject(k.key); // only after the rows are gone
  return gone.length;
}

/** Delete a single article (+ its galley files). Admin/Exco only. */
export async function deleteArticle(actor: Actor, id: string): Promise<boolean> {
  return (await deleteArticles(actor, [id])) > 0;
}

/**
 * Create an author for the managed list. Admin/Exco only.
 *
 * 🛑 IT MINTS THE IDENTITY KEY. A row with a null `source_ref` is invisible to
 * the importer's lookup, so an author typed into the article editor's picker
 * and later carried by a JATS byline would come back as a SECOND row for the
 * same person. Minted only where no live row and no alias already holds the
 * key: a key that named two rows would make the importer's `limit(1)` a coin
 * toss.
 */
export async function createAuthor(actor: Actor, input: { name: string; affiliation?: string }): Promise<AdminAuthor> {
  assertSection(actor, "journal", "write");
  const name = input.name.trim();
  const key = liveAuthorKey(name);
  const { resolveAuthorKey } = await import("./journal-authors.js");
  const taken = (await resolveAuthorKey(key)) !== null;
  const [row] = await db
    .insert(journalAuthors)
    .values({ name, affiliation: input.affiliation?.trim() || null, sourceRef: taken ? null : key })
    .returning({ id: journalAuthors.id, name: journalAuthors.name, affiliation: journalAuthors.affiliation });
  return row!;
}

// ── Single-purchase paywall (article £ / issue £) ─────────────────────────
//
// Non-members can buy one article or a whole issue. The prices are flat and
// GLOBAL — there is no per-article/per-issue override; `access` (open |
// paywall) is the only per-item lever. Payment settles via the project-wide
// Stripe webhook.

// Prices come from Settings → Journal (getJournalPrices), which throws if unset.
// No hardcoded fallback: an unpriced journal can't sell, by design.

/**
 * Can this reader read paywalled content? Staff always; an ACTIVE membership
 * always (the whole archive is included); otherwise a completed single
 * purchase of this article or its issue, held by the account or by this
 * browser's purchase grant (`grants`, services/purchase-grant.ts: a signed-out
 * buyer reads what they paid for without being signed in to anything). A
 * signed-in account is not necessarily a member (a buyer's may not be); this
 * is the check that knows the difference.
 */
export async function hasReadAccess(actor: Actor, articleId: string | null, issueId: string | null, grants: readonly string[] = []): Promise<boolean> {
  if (!articleId && !issueId) return actor?.id ? actor.role !== "member" || (await isCurrentMember(actor)) : false;
  if (actor?.id) {
    if (actor.role !== "member") return true; // admin / exco / registration officer
    // `isCurrentMember` is the ONE definition of member (services/membership-check.ts).
    // The role check above stays here rather than moving into it: staff read by
    // role, which is right, and no one gets a member's PRICE by role, which is
    // also right — the shared predicate answers only the second question.
    if (await isCurrentMember(actor)) return true;
    if (await hasPurchased(actor.id, articleId ?? "", issueId)) return true;
  }
  return grants.length > 0 && (await purchaseGranted(grants, articleId ?? "", issueId));
}

/** A succeeded purchase of this article, or of its whole issue. */
function purchaseOf(articleId: string, issueId: string | null) {
  return and(
    eq(contributions.status, "succeeded"),
    or(
      articleId ? and(eq(contributions.type, "article_purchase"), sql`${contributions.metadata}->>'articleId' = ${articleId}`) : sql`false`,
      issueId ? and(eq(contributions.type, "issue_purchase"), sql`${contributions.metadata}->>'issueId' = ${issueId}`) : sql`false`,
    ),
  );
}

/** Has this account bought this article (or its whole issue)? Succeeded only. */
export async function hasPurchased(memberId: string, articleId: string, issueId: string | null): Promise<boolean> {
  const rows = await db.select({ id: contributions.id }).from(contributions).where(and(eq(contributions.memberId, memberId), purchaseOf(articleId, issueId))).limit(1);
  return rows.length > 0;
}

/** Is one of the purchases this browser holds this article (or its issue)? */
async function purchaseGranted(grants: readonly string[], articleId: string, issueId: string | null): Promise<boolean> {
  const rows = await db.select({ id: contributions.id }).from(contributions).where(and(inArray(contributions.id, [...grants]), purchaseOf(articleId, issueId))).limit(1);
  return rows.length > 0;
}

export type PurchaseResult =
  | { ok: true; checkoutUrl: string | null; contributionId: string }
  // `already_paid`: the signed-in buyer holds it already, or the Stripe page an
  // earlier press opened was paid meanwhile (settled now). `unavailable`:
  // Stripe could not say whether that page is still open, so none opens.
  | { ok: false; reason: "not_found" | "not_configured" | "already_paid" | "unavailable" };

/** Start a single-article purchase: pending contribution + Stripe Checkout.
 *  GUESTS WELCOME — no account needed up front: Stripe collects the email and
 *  the webhook materialises the account from the payment. */
export async function purchaseArticle(actor: Actor, articleId: string, urls: { successUrl: string; cancelUrl: string }): Promise<PurchaseResult> {
  // Nothing is sold where the journal does not run (lib/modules.ts): its
  // purchase routes answer 404 already, and this is the money's own check.
  if (!moduleOn("journal") || !UUID_RE.test(articleId)) return { ok: false, reason: "not_found" };
  const [art] = await db
    .select({ id: journalArticles.id, issueId: journalArticles.issueId })
    .from(journalArticles)
    // Only an article on the site is for sale: a draft has nothing to sell.
    .where(and(eq(journalArticles.id, articleId), eq(journalArticles.access, "paywall"), articleIsPublic()))
    .limit(1);
  if (!art) return { ok: false, reason: "not_found" };
  const { articlePricePennies } = await getJournalPrices();
  return startPurchase(actor?.id ?? null, "article_purchase", articlePricePennies, { articleId: art.id }, art.issueId, urls);
}

/** Start a single-issue purchase (grants all its articles + the issue PDF). */
export async function purchaseIssue(actor: Actor, issueId: string, urls: { successUrl: string; cancelUrl: string }): Promise<PurchaseResult> {
  // As an article's: nothing is sold where the journal does not run.
  if (!moduleOn("journal") || !UUID_RE.test(issueId)) return { ok: false, reason: "not_found" };
  const [issue] = await db
    .select({ id: journalIssues.id })
    .from(journalIssues)
    // Only an issue on the site is for sale, as for an article.
    .where(and(eq(journalIssues.id, issueId), lte(journalIssues.publishedAt, new Date())))
    .limit(1);
  if (!issue) return { ok: false, reason: "not_found" };
  const { issuePricePennies } = await getJournalPrices();
  return startPurchase(actor?.id ?? null, "issue_purchase", issuePricePennies, { issueId: issue.id }, issue.id, urls);
}

/**
 * The pending line and its Stripe page for one purchase.
 *
 * 🛑 ONE PURCHASE, ONE STRIPE PAGE, for a signed-in buyer. Pressing Buy again
 * (a second tab) reuses their pending line for the same article or issue and
 * closes the page the first press opened (`closeEarlierCheckout`); if that page
 * was paid meanwhile, the payment is settled and no second page opens. One
 * they hold already opens none. A guest has no account to find a line by, so
 * each press is its own line; a second payment that settles to the same buyer
 * is given back at settlement (services/stripe.ts, `repeatPurchaseOf`).
 */
async function startPurchase(
  memberId: string | null,
  type: "article_purchase" | "issue_purchase",
  amountPennies: number,
  metadata: { articleId: string } | { issueId: string },
  issueId: string | null,
  urls: { successUrl: string; cancelUrl: string },
): Promise<PurchaseResult> {
  // Dormant-until-keys: no pending row is recorded when payments can't settle.
  if (!isStripeConfigured()) return { ok: false, reason: "not_configured" };
  const articleId = "articleId" in metadata ? metadata.articleId : null;
  let contributionId: string | undefined;
  if (memberId) {
    if (await hasPurchased(memberId, articleId ?? "", issueId)) return { ok: false, reason: "already_paid" };
    const [itemKey, itemId] = articleId ? (["articleId", articleId] as const) : (["issueId", issueId ?? ""] as const);
    const [pending] = await db
      .select({ id: contributions.id, amountPennies: contributions.amountPennies })
      .from(contributions)
      .where(and(eq(contributions.memberId, memberId), eq(contributions.type, type), eq(contributions.status, "pending"), sql`${contributions.metadata}->>${itemKey}::text = ${itemId}`))
      .orderBy(desc(contributions.createdAt))
      .limit(1);
    if (pending) {
      const earlier = await closeEarlierCheckout(pending.id);
      if (earlier === "paid") return { ok: false, reason: "already_paid" };
      if (earlier === "unknown") return { ok: false, reason: "unavailable" };
      // The price follows Settings while unpaid, so a line started before a
      // change charges what the item costs now.
      if (pending.amountPennies !== amountPennies) await db.update(contributions).set({ amountPennies }).where(eq(contributions.id, pending.id));
      contributionId = pending.id;
    }
  }
  if (!contributionId) {
    const [contribution] = await db
      .insert(contributions)
      .values({ memberId, type, amountPennies, status: "pending", metadata })
      .returning({ id: contributions.id });
    contributionId = contribution!.id;
  }
  const checkout = await createContributionCheckout(contributionId, { successUrl: urls.successUrl, cancelUrl: urls.cancelUrl, customerEmail: null });
  return { ok: true, checkoutUrl: checkout.ok ? checkout.url : null, contributionId };
}

// ── Author ↔ member linking ──────────────────────────────────────────────

/** Normalise a person's name for matching: strip accents/punctuation/case so
 *  "Edda van Doorne" ≡ "edda van  doorne". Shared by the author + editor linkers. */
export const normaliseName = (s: string): string =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Link journal authors to member records by normalised name match (the migrated
 * OJS author emails are all placeholders, so name is what we have). Only fills
 * authors with no link yet — a manual link is never overwritten — and skips
 * ambiguous names (two members called the same thing). Maintenance utility for
 * scripts (the importer, and a re-run after the WP member migration); any REST
 * exposure must add assertAdmin.
 */
export type LinkReport = { total: number; linked: number; ambiguous: number; unmatched: number; linkedNames: string[]; ambiguousNames: string[]; unmatchedNames: string[] };

export async function linkAuthorsToMembers(opts: { dryRun?: boolean } = {}): Promise<LinkReport> {
  const memberRows = await db.select({ id: members.id, firstName: members.firstName, lastName: members.lastName }).from(members);
  const byName = new Map<string, string[]>();
  for (const m of memberRows) {
    const k = normaliseName(`${m.firstName} ${m.lastName}`);
    if (k) (byName.get(k) ?? byName.set(k, []).get(k)!).push(m.id);
  }
  const authors = await db
    .select({ id: journalAuthors.id, name: journalAuthors.name })
    .from(journalAuthors)
    .where(isNull(journalAuthors.memberId));
  const linkedNames: string[] = [];
  const ambiguousNames: string[] = [];
  const unmatchedNames: string[] = [];
  for (const a of authors) {
    const ids = byName.get(normaliseName(a.name)) ?? [];
    if (ids.length === 1) {
      if (!opts.dryRun) await db.update(journalAuthors).set({ memberId: ids[0]! }).where(eq(journalAuthors.id, a.id));
      linkedNames.push(a.name);
    } else if (ids.length > 1) {
      ambiguousNames.push(a.name);
    } else {
      unmatchedNames.push(a.name);
    }
  }
  return { total: authors.length, linked: linkedNames.length, ambiguous: ambiguousNames.length, unmatched: unmatchedNames.length, linkedNames, ambiguousNames, unmatchedNames };
}

/**
 * Re-derive an issue's linked editor rows from its free-text `editors` string.
 * The text stays the editable source; this projects it into `journal_issue_editors`
 * (one row per name, in order) and links each to a member by normalised-name match
 * (single match only — ambiguous/unknown names stay unlinked). Idempotent: replaces
 * the issue's editor rows each time. Called whenever the editors text changes.
 */
export async function syncIssueEditors(issueId: string, editorsText: string | null): Promise<void> {
  await db.delete(journalIssueEditors).where(eq(journalIssueEditors.issueId, issueId));
  const names = (editorsText ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (names.length === 0) return;
  const memberRows = await db.select({ id: members.id, firstName: members.firstName, lastName: members.lastName }).from(members);
  const byName = new Map<string, string[]>();
  for (const m of memberRows) {
    const k = normaliseName(`${m.firstName} ${m.lastName}`);
    if (k) (byName.get(k) ?? byName.set(k, []).get(k)!).push(m.id);
  }
  await db.insert(journalIssueEditors).values(
    names.map((name, position) => {
      const ids = byName.get(normaliseName(name)) ?? [];
      return { issueId, name, position, memberId: ids.length === 1 ? ids[0]! : null };
    }),
  );
}

/** Backfill/relink editor rows for every issue from their current editors text.
 *  Run after the member migration (a member may now match a previously-unlinked
 *  name). Returns counts for reporting. */
export async function backfillIssueEditors(): Promise<{ issues: number; editors: number; linked: number }> {
  const issues = await db.select({ id: journalIssues.id, editors: journalIssues.editors }).from(journalIssues);
  let editors = 0;
  let linked = 0;
  for (const iss of issues) {
    await syncIssueEditors(iss.id, iss.editors);
    const rows = await db.select({ memberId: journalIssueEditors.memberId }).from(journalIssueEditors).where(eq(journalIssueEditors.issueId, iss.id));
    editors += rows.length;
    linked += rows.filter((r) => r.memberId).length;
  }
  return { issues: issues.length, editors, linked };
}

export async function getArticleBySlug(slug: string): Promise<ArticleView | null> {
  const [art] = await db
    .select({
      id: journalArticles.id,
      slug: journalArticles.slug,
      title: journalArticles.title,
      subtitle: journalArticles.subtitle,
      abstract: journalArticles.abstract,
      bodyHtml: journalArticles.bodyHtml,
      doi: journalArticles.doi,
      access: journalArticles.access,
      publishedAt: journalArticles.publishedAt,
      firstPage: journalArticles.firstPage,
      lastPage: journalArticles.lastPage,
      issueId: journalArticles.issueId,
      section: journalSections.title,
      reviewedWorkTitle: journalArticles.reviewedWorkTitle,
      reviewedWorkAuthors: journalArticles.reviewedWorkAuthors,
      reviewedWorkPublisher: journalArticles.reviewedWorkPublisher,
      reviewedWorkYear: journalArticles.reviewedWorkYear,
      reviewedWorkIsbn: journalArticles.reviewedWorkIsbn,
    })
    .from(journalArticles)
    .leftJoin(journalSections, eq(journalSections.id, journalArticles.sectionId))
    // Only publicly visible articles (a null publishedAt is a draft/online-first
    // not yet released), mirroring the events service's published gate.
    .where(and(eq(journalArticles.slug, slug), articleIsPublic()))
    .limit(1);
  if (!art) return null;

  const issueRow = art.issueId
    ? (await db.select().from(journalIssues).where(eq(journalIssues.id, art.issueId)).limit(1))[0]
    : undefined;
  // What buying the whole issue gets: its published articles, the count the
  // issue page's table of contents shows (`getIssueWithToc`).
  const issueArticleCount = issueRow
    ? Number((await db.select({ n: count() }).from(journalArticles).where(and(eq(journalArticles.issueId, issueRow.id), articleIsPublic())))[0]?.n ?? 0)
    : 0;

  const authorRows = await db
    .select({ id: journalAuthors.id, name: bylineName, affiliation: journalAuthors.affiliation, orcid: journalAuthors.orcid, position: articleAuthors.position })
    .from(articleAuthors)
    .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
    .where(eq(articleAuthors.articleId, art.id))
    .orderBy(asc(articleAuthors.position));

  const refRows = await readReferences(db, art.id);


  // More by the primary author (other articles), and related (same issue).
  const primaryId = authorRows[0]?.id;
  const moreByAuthor = primaryId
    ? (
        await db
          .select({ slug: journalArticles.slug, title: journalArticles.title, volume: journalIssues.volume, number: journalIssues.number })
          .from(articleAuthors)
          .innerJoin(journalArticles, eq(journalArticles.id, articleAuthors.articleId))
          .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
          .where(and(eq(articleAuthors.authorId, primaryId), ne(journalArticles.id, art.id), articleIsPublic()))
          .orderBy(desc(journalArticles.publishedAt))
          .limit(3)
      ).map((r) => ({ slug: r.slug, title: r.title, ref: issueName(r) }))
    : [];

  // Related: the precomputed similarity cache (ported from OJS's
  // smarter-similar-articles — hybrid TF-IDF + embeddings, ranked). Falls back
  // to same-issue neighbours for articles without cache rows (e.g. new ones,
  // until the recompute job is built — see docs/backlog.md).
  let related = (
    await db
      .select({ slug: journalArticles.slug, title: journalArticles.title, volume: journalIssues.volume, number: journalIssues.number })
      .from(relatedArticles)
      .innerJoin(journalArticles, eq(journalArticles.id, relatedArticles.relatedId))
      .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
      .where(and(eq(relatedArticles.articleId, art.id), articleIsPublic()))
      .orderBy(asc(relatedArticles.position))
      .limit(5)
  ).map((r) => ({ slug: r.slug, title: r.title, ref: issueName(r) }));
  if (related.length === 0 && art.issueId) {
    related = (
      await db
        .select({ slug: journalArticles.slug, title: journalArticles.title, volume: journalIssues.volume, number: journalIssues.number })
        .from(journalArticles)
        .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
        // Published neighbours only: an undated draft in the issue stays unseen.
        .where(and(eq(journalArticles.issueId, art.issueId), ne(journalArticles.id, art.id), articleIsPublic()))
        .orderBy(asc(journalArticles.createdAt))
        .limit(3)
    ).map((r) => ({ slug: r.slug, title: r.title, ref: issueName(r) }));
  }

  const { articlePricePennies, issuePricePennies } = await getJournalPrices();
  const year = art.publishedAt?.getUTCFullYear() ?? "";
  const names = authorRows.map((a) => a.name);
  // The one-line "cite as" shown on the article page: APA-shaped, with the
  // page range a reader needs to find the article in print.
  //
  // ⚠ This duplicates the APA branch of lib/citation.ts, which builds the same
  // string plus five other formats for the same page. Change the two together,
  // or collapse this into buildCitations().APA, which alters the displayed text
  // on every article page and so deserves its own look.
  const pages = art.firstPage != null ? (art.lastPage != null && art.lastPage !== art.firstPage ? `, ${art.firstPage}\u2013${art.lastPage}` : `, ${art.firstPage}`) : "";
  const citation =
    `${authorList(names)} (${year}). ${art.title}. ${JOURNAL_TITLE}, ${issueRow?.volume ?? "?"}(${issueRow?.number ?? "?"})${pages}.` +
    (art.doi ? ` https://doi.org/${art.doi}` : "");

  return {
    id: art.id,
    slug: art.slug,
    title: art.title,
    subtitle: art.subtitle,
    section: art.section,
    // Only actual book reviews carry a "Review of: …" box — not the book-reviews
    // editorial (which a naïve /book review/ match would wrongly include).
    reviewedWork:
      isBookReviewSection(art.section) && art.reviewedWorkTitle
        ? {
            title: art.reviewedWorkTitle,
            authors: art.reviewedWorkAuthors,
            publisher: art.reviewedWorkPublisher,
            year: art.reviewedWorkYear,
            isbn: art.reviewedWorkIsbn,
          }
        : null,
    abstract: art.abstract,
    bodyHtml: art.bodyHtml,
    doi: art.doi,
    access: art.access,
    pricePennies: art.access === "paywall" ? articlePricePennies : null,
    publishedAt: art.publishedAt,
    firstPage: art.firstPage,
    lastPage: art.lastPage,
    issue: issueRow
      ? {
          id: issueRow.id,
          slug: issueRow.slug,
          volume: issueRow.volume,
          number: issueRow.number,
          title: issueRow.title ?? "",
          pricePennies: issuePricePennies,
          articleCount: issueArticleCount,
        }
      : null,
    // Canonical or nothing (lib/orcid.ts): the page links it, so a stored iD
    // that is not one shows no link rather than a broken one.
    authors: authorRows.map((a) => ({ name: a.name, affiliation: a.affiliation, orcid: normaliseOrcid(a.orcid) })),
    references: refRows.map((r) => ({ text: r.text, doi: r.doi ?? null, html: r.html, kind: r.kind, placed: r.placed })),
    galleys: await listGalleys(art.id),
    citation,
    moreByAuthor,
    related,
  };
}
