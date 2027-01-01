import { createHash } from "node:crypto";

import { and, asc, eq, inArray } from "drizzle-orm";

import { db } from "../db/client.js";
import { articleAuthors, journalArticles, journalAuthors, journalIssues, journalSections } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { joinAnd } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { issueName } from "../lib/issue-name.js";
import { assertVisible, changedPart, keyWords, linksIn, lookalikesIn, QUOTED } from "./agent-changes.js";
import { readPageRange, readReferenceKind, referenceKindNow, type PageRange, type ReferenceKindWas } from "./article-corrections.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";

// THE JOURNAL'S HELD WRITE THROUGH A KEY (phase 3a): `change_article`, the
// article screen's save (PATCH /api/journal/[id]), its "Add article" (POST
// /api/journal) and the new author its byline picker adds (POST
// /api/journal/authors). Built as events' are (services/agent-events-changes.ts):
//
//   assertArticleChange   Journal at Edit, as the screen, then everything that
//                         would refuse the save, run before the hold
//                         (services/agent-journal-holds.ts `check`) and again
//                         when it runs;
//   articleChangeSubject  what the owner reads, from Harbour's own records,
//                         with a SNAPSHOT of what it was asked about;
//   changeArticleForKey   the screen's own services (`createArticle`,
//                         `createAuthor`, `updateArticle`, then `depositArticle`
//                         as the route does), filed "via key".
//
// 🛑 A KEY NEVER TYPES A DOI. Harbour mints it, and the screen shows it read
// only: a typed one would be deposited with Crossref, which registers it for
// good. The save deposits the article's own DOI again, as every save on the
// screen does, so the card says what Crossref is sent, and that a registered
// DOI can be corrected but never withdrawn. Its address (the article's page)
// never changes here: the save keeps the slug.
//
// 🛑 WORDS OTHERS TYPED ARE QUOTED AS THEIRS. An author's name, a title or an
// abstract came from an import, staff or another key: the card quotes each
// through `keyWords`, flags an added author whose name mixes alphabets, and
// binds every name it shows into the snapshot, so a rename in between voids
// the yes. The key's own words are refused with a hidden character, a link or
// a lookalike word, and marked "the key's".

export const digest = (parts: unknown): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const present = (facts: (string | null | undefined | false)[]): string => facts.filter((f): f is string => Boolean(f)).join(". ");
export const quote = (s: string | null | undefined): string => `“${keyWords(s ?? "")}”`;
const articleInHarbour = (id: string): string => `${baseUrl()}/admin/journal/${id}`;
const JOURNAL_IN_HARBOUR = (): string => `${baseUrl()}/admin/journal`;
const NO_ARTICLE = "No article with that id in Harbour.";
/** The most authors one byline names. */
export const MAX_AUTHORS = 30;

/** The article's words a key may change, by the tool's argument and the
 *  `ArticleUpdate` field the screen's save sets. */
export const ARTICLE_TEXT = {
  title: "title",
  subtitle: "subtitle",
  abstract: "abstract",
  reviewed_title: "reviewedWorkTitle",
  reviewed_authors: "reviewedWorkAuthors",
  reviewed_publisher: "reviewedWorkPublisher",
  reviewed_isbn: "reviewedWorkIsbn",
} as const;
type TextArg = keyof typeof ARTICLE_TEXT;
const TEXT_ARGS = Object.keys(ARTICLE_TEXT) as TextArg[];

const FIELD_NAME: Record<TextArg | "access" | "published_date" | "issue" | "section" | "reviewed_year" | "authors", string> = {
  title: "title",
  subtitle: "subtitle",
  abstract: "abstract",
  reviewed_title: "reviewed book's title",
  reviewed_authors: "reviewed book's authors",
  reviewed_publisher: "reviewed book's publisher",
  reviewed_isbn: "reviewed book's ISBN",
  reviewed_year: "reviewed book's year",
  access: "access",
  published_date: "published date",
  issue: "issue",
  section: "section",
  authors: "authors",
};

type Row = typeof journalArticles.$inferSelect;
export type Named = { id: string; name: string };
/** One author a call asks for: one on file, or a new one in the key's words. */
type WantAuthor = { id: string } | { name: string; affiliation: string | null };
export type IssueRow = { id: string; volume: number | null; number: number | null };

type Change =
  | { arg: TextArg; before: string; after: string }
  | { arg: "access"; before: "open" | "paywall"; after: "open" | "paywall" }
  | { arg: "published_date"; before: string | null; after: string | null }
  | { arg: "issue"; before: IssueRow | null; after: IssueRow | null }
  | { arg: "section"; before: Named | null; after: Named | null }
  | { arg: "reviewed_year"; before: number | null; after: number | null };

export type ArticlePlan = {
  /** The article, or null for a new one. */
  row: Row | null;
  /** A new article's title. */
  newTitle: string | null;
  changes: Change[];
  authors: { before: Named[]; after: WantAuthor[]; known: Map<string, Named> } | null;
  /** Its printed pages, which the screen saves apart and never deposits. */
  pages: { before: PageRange; after: PageRange } | null;
  /** One of its references' kind, a call of its own, never deposited either. */
  reference: { id: string; before: ReferenceKindWas; after: string } | null;
  /** Its DOI, once saved, is deposited again (the screen's save). */
  deposits: boolean;
};

const REFERENCE_NOTE = "The public journal site still has the old reference.";
const PAGES_NOTE = "The public journal site still has the old page numbers.";

/** Nothing asked but the article's printed pages (with what every write takes). */
const PAGE_ARGS = new Set(["article_id", "first_page", "last_page", "request", "dry_run"]);
export const onlyPages = (body: Record<string, unknown>): boolean => {
  const asked = Object.keys(body).filter((k) => body[k] !== undefined);
  return typeof body.article_id === "string" && asked.every((k) => PAGE_ARGS.has(k)) && asked.some((k) => k === "first_page" || k === "last_page");
};

/** Nothing asked but one reference's kind. */
const REFERENCE_ARGS = new Set(["article_id", "reference_id", "reference_kind", "request", "dry_run"]);
const asksReference = (body: Record<string, unknown>): boolean => body.reference_id !== undefined || body.reference_kind !== undefined;
export const onlyReference = (body: Record<string, unknown>): boolean =>
  typeof body.article_id === "string" && asksReference(body) && Object.keys(body).every((k) => body[k] === undefined || REFERENCE_ARGS.has(k));

const nameKey = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();
/** The first year a published date may name. */
const FIRST_YEAR = 1950;

/** The author on file a new name would be the same person as, by the
 *  importer's keys (and the aliases a rename or merge left), or by the name
 *  without accents, punctuation or case; null when none. `byPlainName` maps
 *  each author's normalised name to their id, loaded once per call. */
async function authorHolding(name: string, byPlainName: () => Promise<Map<string, string>>): Promise<string | null> {
  const [{ liveAuthorKey, ojsAuthorKey }, { resolveAuthorKey }, { normaliseName }] = await Promise.all([import("../lib/journal-authors.js"), import("./journal-authors.js"), import("./journal.js")]);
  const byKey = (await resolveAuthorKey(liveAuthorKey(name))) ?? (await resolveAuthorKey(ojsAuthorKey(name)));
  if (byKey) return byKey;
  return (await byPlainName()).get(normaliseName(name)) ?? null;
}

/** Every author's normalised name to their id (the first on file wins), loaded
 *  on the first call only. */
function plainNamesOnce(): () => Promise<Map<string, string>> {
  let loaded: Promise<Map<string, string>> | null = null;
  return () =>
    (loaded ??= (async () => {
      const { normaliseName } = await import("./journal.js");
      const all = await db.select({ id: journalAuthors.id, name: journalAuthors.name }).from(journalAuthors);
      const map = new Map<string, string>();
      for (const a of all) {
        const k = normaliseName(a.name);
        if (!map.has(k)) map.set(k, a.id);
      }
      return map;
    })());
}
export const day = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);
export const isPublic = (date: string | null, now: Date): boolean => date !== null && new Date(`${date}T00:00:00Z`).getTime() <= now.getTime();
export const issueLabel = (i: IssueRow | null): string => (i ? issueName(i) : "no issue");

/** Plain words a key writes that the public reads as the Society's: none
 *  hidden, no link or web address, and no word mixing alphabets. */
export function assertPlain(field: string, before: string, text: string): void {
  assertVisible(field, before, text);
  // Each one new, not a count: swapping one address for another is a new one.
  const hadLinks = linksIn(before);
  const hadLookalikes = lookalikesIn(before);
  if ([...linksIn(text)].some((l) => !hadLinks.has(l))) throw new ServiceError("invalid", `A key can't put a link or web address in the ${field}.`);
  if ([...lookalikesIn(text)].some((l) => !hadLookalikes.has(l))) throw new ServiceError("invalid", `A key can't put a word that mixes alphabets, or one in punycode, in the ${field}.`);
}

/** A published date that is a real day ("2026-02-30" would roll into
 *  March), in the journal's lifetime. */
export function assertPublishedDay(date: string): void {
  const d = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date || d.getUTCFullYear() < FIRST_YEAR || d.getUTCFullYear() > 2100) {
    throw new ServiceError("invalid", `Give the published date as a real day, YYYY-MM-DD, from ${FIRST_YEAR} on.`);
  }
}

/** Whether an article has something to read once dated onto the site: its
 *  PDF, its full text or a file. */
export async function hasReadable(row: { id: string; pdfPath: string | null; bodyHtml: string | null }): Promise<boolean> {
  return Boolean(row.pdfPath || row.bodyHtml || (await (await import("./galleys.js")).listGalleys(row.id)).length > 0);
}

async function articleRow(id: string): Promise<Row | null> {
  if (!UUID_RE.test(id)) return null;
  const [row] = await db.select().from(journalArticles).where(eq(journalArticles.id, id)).limit(1);
  return row ?? null;
}

async function issueById(id: string | null): Promise<IssueRow | null> {
  if (!id) return null;
  const [row] = await db.select({ id: journalIssues.id, volume: journalIssues.volume, number: journalIssues.number }).from(journalIssues).where(eq(journalIssues.id, id)).limit(1);
  return row ?? null;
}

async function sectionById(id: string | null): Promise<Named | null> {
  if (!id) return null;
  const [row] = await db.select({ id: journalSections.id, name: journalSections.title }).from(journalSections).where(eq(journalSections.id, id)).limit(1);
  return row ?? null;
}

async function bylineOf(articleId: string): Promise<Named[]> {
  return db
    .select({ id: journalAuthors.id, name: journalAuthors.name })
    .from(articleAuthors)
    .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
    .where(eq(articleAuthors.articleId, articleId))
    .orderBy(asc(articleAuthors.position));
}

/** The authors a call asks for, in order, each once, or undefined. */
function authorsOf(body: Record<string, unknown>): WantAuthor[] | undefined {
  if (!Array.isArray(body.authors)) return undefined;
  const seen = new Set<string>();
  const out: WantAuthor[] = [];
  for (const raw of body.authors as unknown[]) {
    const a = raw as { author_id?: unknown; new_name?: unknown; affiliation?: unknown } | null;
    if (a && typeof a.author_id === "string") {
      if (seen.has(a.author_id)) continue;
      seen.add(a.author_id);
      out.push({ id: a.author_id });
    } else if (a && typeof a.new_name === "string") {
      const name = a.new_name.trim().replace(/\s+/g, " ");
      if (seen.has(`new:${nameKey(name)}`)) continue;
      seen.add(`new:${nameKey(name)}`);
      out.push({ name, affiliation: typeof a.affiliation === "string" && a.affiliation.trim() ? a.affiliation.trim() : null });
    } else {
      throw new ServiceError("invalid", "Give each author as author_id (from journal_authors) or new_name.");
    }
  }
  return out;
}

const textOf = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The issue a call names, by volume and number; null to take it out of one. */
export async function wantedIssue(body: Record<string, unknown>): Promise<IssueRow | null | undefined> {
  if (body.issue === undefined) return undefined;
  if (body.issue === null) return null;
  const want = body.issue as { volume?: unknown; number?: unknown };
  const [found] = await db
    .select({ id: journalIssues.id, volume: journalIssues.volume, number: journalIssues.number })
    .from(journalIssues)
    .where(and(eq(journalIssues.volume, Number(want.volume)), eq(journalIssues.number, Number(want.number))))
    .limit(1);
  if (!found) throw new ServiceError("not_found", `No issue ${String(want.volume)}.${String(want.number)} in Harbour: journal_issues lists them.`);
  return found;
}

/** The section a call names, by its title; null to take it out of one. */
export async function wantedSection(body: Record<string, unknown>): Promise<Named | null | undefined> {
  if (body.section === undefined) return undefined;
  if (body.section === null || textOf(body.section) === "") return null;
  const sections = await db.select({ id: journalSections.id, name: journalSections.title }).from(journalSections).orderBy(asc(journalSections.position));
  const found = sections.find((s) => nameKey(s.name) === nameKey(String(body.section)));
  if (!found) throw new ServiceError("not_found", `No section of that name. The sections are ${joinAnd(sections.map((s) => `“${keyWords(s.name)}”`))}.`);
  return found;
}

/** Every asked field as the article holds it now and as the save would leave
 *  it, in the form `updateArticle` stores it, only where they differ. */
async function fieldChanges(row: Row | null, body: Record<string, unknown>, defaultAccess: "open" | "paywall"): Promise<Change[]> {
  const out: Change[] = [];
  for (const arg of TEXT_ARGS) {
    if (body[arg] === undefined) continue;
    if (arg === "title" && !row) continue; // a new article's title is its own line
    const before = row ? ((row[ARTICLE_TEXT[arg]] as string | null) ?? "") : "";
    const after = textOf(body[arg]);
    if (before !== after) out.push({ arg, before, after });
  }
  if (body.access === "open" || body.access === "paywall") {
    const before = row?.access ?? defaultAccess;
    if (before !== body.access) out.push({ arg: "access", before, after: body.access });
  }
  if (body.published_date !== undefined) {
    const before = day(row?.publishedAt ?? null);
    const after = typeof body.published_date === "string" && body.published_date ? body.published_date : null;
    if (before !== after) out.push({ arg: "published_date", before, after });
  }
  const issue = await wantedIssue(body);
  if (issue !== undefined && (row?.issueId ?? null) !== (issue?.id ?? null)) out.push({ arg: "issue", before: await issueById(row?.issueId ?? null), after: issue });
  const section = await wantedSection(body);
  if (section !== undefined && (row?.sectionId ?? null) !== (section?.id ?? null)) out.push({ arg: "section", before: await sectionById(row?.sectionId ?? null), after: section });
  if (body.reviewed_year !== undefined) {
    const before = row?.reviewedWorkYear ?? null;
    const after = typeof body.reviewed_year === "number" ? Math.round(body.reviewed_year) : null;
    if (before !== after) out.push({ arg: "reviewed_year", before, after });
  }
  return out;
}

const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean => JSON.stringify(a) === JSON.stringify(b);
const wantKey = (w: WantAuthor): string => ("id" in w ? w.id : `new:${nameKey(w.name)}`);

/**
 * May `actor` change this article (or add one, with no `article_id`), as
 * asked? Journal at Edit, as the article screen. Then at least one thing that
 * differs from what it holds now (or `deposit_doi` on an article with a DOI
 * to deposit), the key's words plain and short enough to show its owner in
 * full, and each author on file or a new name no author holds yet.
 */
export async function assertArticleChange(actor: Actor, body: Record<string, unknown>): Promise<ArticlePlan> {
  assertSection(actor, "journal", "write");
  const id = typeof body.article_id === "string" ? body.article_id : null;
  const row = id ? await articleRow(id) : null;
  if (id && !row) throw new ServiceError("not_found", NO_ARTICLE);
  const inHarbour = row ? `change it on the article's page in Harbour: ${articleInHarbour(row.id)}` : `add it in Harbour: ${JOURNAL_IN_HARBOUR()}`;

  if (asksReference(body)) {
    if (!row || !onlyReference(body)) throw new ServiceError("invalid", "A reference's kind is changed in a call of its own: article_id, reference_id and reference_kind.");
    const after = readReferenceKind(body.reference_kind);
    const referenceId = typeof body.reference_id === "string" ? body.reference_id : "";
    const before = await referenceKindNow(actor, row.id, referenceId);
    if (!before) throw new ServiceError("not_found", "No such reference on this article: journal_articles with references true lists them.");
    if (before.kind === after) throw new ServiceError("invalid", "The reference has that kind already.");
    return { row, newTitle: null, changes: [], authors: null, pages: null, reference: { id: referenceId, before, after }, deposits: false };
  }

  let newTitle: string | null = null;
  if (!row) {
    newTitle = textOf(body.title);
    if (!newTitle) throw new ServiceError("invalid", "Give a new article its title, or give article_id to change one.");
    assertPlain("title", "", newTitle);
    if (newTitle.length > QUOTED) throw new ServiceError("invalid", `A new article's title is at most ${QUOTED} characters.`);
    if (body.deposit_doi === true) throw new ServiceError("invalid", "A new article has no DOI to deposit: Harbour mints one when its PDF is added.");
  }

  const { getDefaultArticleAccess } = await import("./settings.js");
  const changes = await fieldChanges(row, body, row ? row.access : await getDefaultArticleAccess());
  for (const c of changes) {
    if (c.arg === "access" || c.arg === "published_date" || c.arg === "issue" || c.arg === "section" || c.arg === "reviewed_year") continue;
    if (c.arg === "title" && !c.after) throw new ServiceError("invalid", "An article keeps a title.");
    assertPlain(FIELD_NAME[c.arg], c.before, c.after);
    const part = !c.before ? { before: "", after: c.after } : !c.after ? { before: c.before, after: "" } : changedPart(c.before, c.after);
    if (part.before.length > QUOTED || part.after.length > QUOTED) {
      throw new ServiceError("invalid", `That changes too much of the ${FIELD_NAME[c.arg]} to show its owner in full. Change at most ${QUOTED} characters in one place per call, or ${inHarbour}.`);
    }
  }
  const published = changes.find((c) => c.arg === "published_date");
  if (published?.after) {
    assertPublishedDay(published.after);
    // Dated onto the site, it would offer readers (and buyers) nothing.
    if (!row || !(await hasReadable(row))) {
      throw new ServiceError("invalid", `This article has no PDF or full text yet, so it can't be dated onto the site. Add its PDF in Harbour first: ${row ? articleInHarbour(row.id) : JOURNAL_IN_HARBOUR()}`);
    }
  }

  let authors: ArticlePlan["authors"] = null;
  const wanted = authorsOf(body);
  if (wanted) {
    if (wanted.length > MAX_AUTHORS) throw new ServiceError("invalid", `An article names at most ${MAX_AUTHORS} authors.`);
    const ids = wanted.flatMap((w) => ("id" in w ? [w.id] : []));
    if (ids.some((x) => !UUID_RE.test(x))) throw new ServiceError("not_found", "No such author: find them with journal_authors.");
    const known = new Map((ids.length ? await db.select({ id: journalAuthors.id, name: journalAuthors.name }).from(journalAuthors).where(inArray(journalAuthors.id, ids)) : []).map((a) => [a.id, a]));
    if (ids.some((x) => !known.has(x))) throw new ServiceError("not_found", "One of the authors isn't in Harbour: find them with journal_authors.");
    const byPlainName = plainNamesOnce();
    for (const w of wanted) {
      if ("id" in w) continue;
      if (!w.name) throw new ServiceError("invalid", "A new author needs a name.");
      if (w.name.length > 200 || (w.affiliation?.length ?? 0) > 200) throw new ServiceError("invalid", "A new author's name and affiliation are at most 200 characters each.");
      assertPlain("new author's name", "", w.name);
      if (w.affiliation) assertPlain("new author's affiliation", "", w.affiliation);
      // A second author of the same name splits one person's articles in two,
      // and the importer would file their next articles under the key's: the
      // one on file is named by its id, matched as the importer and the
      // linkers match (its keys and aliases, then the name without accents
      // or punctuation).
      if (w.name !== w.name.normalize("NFKC")) throw new ServiceError("invalid", "Type the new author's name in ordinary letters.");
      const clash = await authorHolding(w.name, byPlainName);
      if (clash) throw new ServiceError("invalid", `An author of that name is in Harbour already: give author_id ${clash}.`);
    }
    const before = row ? await bylineOf(row.id) : [];
    if (!sameList(before.map((b) => b.id), wanted.map(wantKey))) authors = { before, after: wanted, known };
  }

  let pages: ArticlePlan["pages"] = null;
  if (body.first_page !== undefined || body.last_page !== undefined) {
    const before = { firstPage: row?.firstPage ?? null, lastPage: row?.lastPage ?? null };
    const after = readPageRange(body.first_page === undefined ? before.firstPage : body.first_page, body.last_page === undefined ? before.lastPage : body.last_page);
    if (before.firstPage !== after.firstPage || before.lastPage !== after.lastPage) pages = { before, after };
  }

  // The screen's save deposits the article's DOI again when it has one and an
  // issue (services/doi.ts `depositArticle`); a new article has none.
  const issueAfter = changes.find((c) => c.arg === "issue");
  const hasIssueAfter = issueAfter ? Boolean(issueAfter.after) : Boolean(row?.issueId);
  // Without a published date Crossref would be sent this year's: not deposited.
  const dateAfter = published ? published.after : day(row?.publishedAt ?? null);
  const deposits = !onlyPages(body) && Boolean(row?.doi) && hasIssueAfter && dateAfter !== null;
  // Crossref refuses a record with no contributor.
  const bylineAfter = authors ? authors.after.length : row ? (await bylineOf(row.id)).length : 0;
  if (row?.doi && bylineAfter === 0 && (authors || deposits)) throw new ServiceError("invalid", "An article with a DOI keeps at least one author: Crossref refuses a record with none.");
  if (body.deposit_doi === true && !deposits) {
    throw new ServiceError("invalid", row?.doi ? (hasIssueAfter ? "An article with no published date is not deposited: date it first." : "An article with no issue is not deposited: put it in an issue first.") : "This article has no DOI to deposit: Harbour mints one when its PDF is added.");
  }
  if (row && changes.length === 0 && !authors && !pages && body.deposit_doi !== true) {
    throw new ServiceError("invalid", "Name at least one thing to change, different from what the article has now, or deposit_doi true to deposit its DOI again.");
  }
  return { row, newTitle, changes, authors, pages, reference: null, deposits };
}

/**
 * 🛑 IS THIS CHANGE HELD? Only when it goes public or reaches Crossref (the
 * 2 Nov hold rule; : the article has a published date (on the
 * site now, or on its day with nobody looking again), the change gives it
 * one, or it asks for a deposit. An undated article's save deposits nothing
 * (services/doi.ts `depositArticle` needs a date) and a key's save never
 * mints a DOI, so any other change, a new article included, is ordinary and
 * can be put back on its page. Read by `change_article`'s handler, never
 * the agent (lib/mcp-tools/journal.ts `ARTICLE_LIVE_FLAG`).
 */
export async function articleChangeHeld(body: Record<string, unknown>): Promise<boolean> {
  // Neither is ever deposited, and Undo puts either back. A reference asked for
  // with anything else is refused by `assertArticleChange`, which says so.
  if (onlyPages(body) || asksReference(body)) return false;
  if (body.deposit_doi === true) return true;
  if (typeof body.published_date === "string" && body.published_date) return true;
  const id = typeof body.article_id === "string" ? body.article_id : null;
  const row = id ? await articleRow(id) : null;
  return Boolean(row?.publishedAt);
}

/** Make the change, as the owner allowed: the article screen's own services,
 *  then its DOI queued for deposit as the screen's save queues it. Filed "via
 *  key". */
export async function changeArticleForKey(actor: Actor, body: Record<string, unknown>, held = true): Promise<{ id: string; title: string; created: boolean; changed: string[]; deposited: boolean; note?: string }> {
  const plan = await assertArticleChange(actor, body);
  // Run unheld, it must still be off the site: dated in between, it waits.
  if (!held && (plan.deposits || (await articleChangeHeld(body)))) throw new ServiceError("invalid", "The article is on the site now, or would be. Send the call again.");
  if (plan.reference) {
    const { setReferenceKind } = await import("./article-corrections.js");
    const done = await setReferenceKind(actor, plan.row!.id, plan.reference.id, plan.reference.after, { expected: plan.reference.before.kind });
    return { id: plan.row!.id, title: done.title, created: false, changed: ["reference_kind"], deposited: false, ...(done.published && done.reshown ? { note: REFERENCE_NOTE } : {}) };
  }
  const journal = await import("./journal.js");
  const issue = plan.changes.find((c) => c.arg === "issue");
  const section = plan.changes.find((c) => c.arg === "section");
  let id = plan.row?.id ?? null;
  if (!id) {
    const made = await journal.createArticle(actor, plan.newTitle!, {
      issueId: (issue?.after as IssueRow | null | undefined)?.id ?? undefined,
      sectionId: (section?.after as Named | null | undefined)?.id ?? undefined,
    });
    id = made.id;
  }
  const input: import("./journal.js").ArticleUpdate = {};
  for (const c of plan.changes) {
    if (c.arg === "access") input.access = c.after;
    else if (c.arg === "published_date") input.publishedDate = c.after ?? "";
    else if (c.arg === "issue") input.issueId = c.after?.id ?? null;
    else if (c.arg === "section") input.sectionId = c.after?.id ?? null;
    else if (c.arg === "reviewed_year") input.reviewedWorkYear = c.after;
    else if (c.arg === "title") input.title = c.after;
    else input[ARTICLE_TEXT[c.arg]] = c.after || null;
  }
  if (plan.authors) {
    const ids: string[] = [];
    for (const w of plan.authors.after) ids.push("id" in w ? w.id : (await journal.createAuthor(actor, { name: w.name, affiliation: w.affiliation ?? undefined })).id);
    input.authorIds = ids;
  }
  // Said only of an article the public journal can already hold.
  let pagesNote: { note?: string } = {};
  if (plan.pages) {
    const { setArticlePages } = await import("./article-corrections.js");
    const done = await setArticlePages(actor, id, plan.pages.after, { expected: plan.pages.before });
    if (done.published) pagesNote = { note: PAGES_NOTE };
    if (onlyPages(body)) return { id, title: plan.row!.title, created: false, changed: ["pages"], deposited: false, ...pagesNote };
  }
  const saved = await journal.updateArticle(actor, id, input);
  if (!saved) throw new ServiceError("not_found", NO_ARTICLE);
  if (plan.deposits) {
    const { depositArticle } = await import("./doi.js");
    await depositArticle(actor, id);
  }
  const changed = [...plan.changes.map((c) => c.arg as string), ...(plan.authors ? ["authors"] : []), ...(plan.pages ? ["pages"] : [])];
  const { recordAudit } = await import("./audit.js");
  await recordAudit({
    actor,
    action: plan.row ? "journal.article_changed" : "journal.article_added",
    subjectLabel: saved.title,
    detail: { articleId: id, fields: changed, doiDeposited: plan.deposits },
  });
  return { id, title: saved.title, created: !plan.row, changed, deposited: plan.deposits, ...pagesNote };
}
