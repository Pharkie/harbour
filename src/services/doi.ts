import { and, asc, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { baseUrl, env } from "../lib/env.js";
import { splitAuthorName } from "../lib/author-name.js";
import { UUID_RE } from "../lib/ids.js";
import { isOjsBornIssue } from "../lib/journal-doi.js";
import { crossrefParts, type RenderFieldSpan } from "../lib/journal-references.js";
import { normaliseOrcid } from "../lib/orcid.js";
import { DOI_PREFIX, JOURNAL_ISSN_ONLINE, JOURNAL_TITLE, ORG_CONTACT_EMAIL, ORG_NAME } from "../lib/org.js";
import { articleAuthors, journalArticles, journalAuthors, journalIssues } from "../db/schema/index.js";
import { bylineName } from "./article-byline.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { withUniqueRetry } from "./db-retry.js";
import { readReferences, type ReadReference } from "./journal-citation-fields.js";
import { actorById } from "./staff-roles.js";

// DOI provisioning for journal articles (D4). Lifecycle: assigned → submitted →
// registered (+ error / stale). Crossref deposit is ASYNCHRONOUS — a 200 means
// "batch received" (submitted), not registered; registration is confirmed by a
// later status check. Dormant until Crossref depositor credentials are set.

export { DOI_PREFIX }; // re-exported for back-compat (canonical home is lib/org)
const CR_USER = env("CROSSREF_DEPOSITOR_USER");
const CR_PASS = env("CROSSREF_DEPOSITOR_PASS");
const CR_DEPOSITOR_NAME = env("CROSSREF_DEPOSITOR_NAME") ?? ORG_NAME;
const CR_DEPOSITOR_EMAIL = env("CROSSREF_DEPOSITOR_EMAIL") ?? ORG_CONTACT_EMAIL;
const CR_JOURNAL_ISSN = JOURNAL_ISSN_ONLINE;
const CR_DEPOSIT_URL = env("CROSSREF_DEPOSIT_URL") ?? "https://api.crossref.org/v2/deposits";
const CR_STATUS_URL = env("CROSSREF_STATUS_URL") ?? "https://doi.crossref.org/servlet/submissionDownload";
const JOURNAL_LICENSE = env("JOURNAL_LICENSE_URL"); // default per-article licence
const BASE_URL = baseUrl();

export const isCrossrefConfigured = (): boolean => Boolean(CR_USER && CR_PASS);

// --- Pure helpers (unit-tested) ---

export function doiSuffix(volume: number | null, number: number | null, seq: number): string {
  return `ea.${volume ?? 0}.${number ?? 0}.${String(seq).padStart(3, "0")}`;
}
/** The issue's OWN DOI suffix — the whole issue, no per-article sequence. */
export function issueDoiSuffix(volume: number | null, number: number | null): string {
  return `ea.${volume ?? 0}.${number ?? 0}`;
}
export const fullDoi = (prefix: string, suffix: string): string => `${prefix}/${suffix}`;

const xmlEsc = (s: string | null | undefined): string =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function personName(
  name: string,
  orcid: string | null | undefined,
  first: boolean,
  orcidAuthenticated = false,
): string {
  const { given, family: surname, suffix } = splitAuthorName(name);
  // Crossref's schema pins <ORCID> to https?://orcid.org/NNNN-NNNN-NNNN-NNN[X0-9]
  // (common4.4.2.xsd) and checks the digit on deposit, so anything that does not
  // canonicalise is dropped rather than sent — one bad iD fails the whole batch.
  // `authenticated` defaults to false in the schema: true means the author signed
  // in at ORCID themselves. Every iD Harbour holds is an editorial assertion.
  const canonical = normaliseOrcid(orcid);
  const orcidEl = canonical
    ? `<ORCID${orcidAuthenticated ? ' authenticated="true"' : ""}>${xmlEsc(canonical)}</ORCID>`
    : "";
  return `<person_name sequence="${first ? "first" : "additional"}" contributor_role="author">${given ? `<given_name>${xmlEsc(given)}</given_name>` : ""}<surname>${xmlEsc(surname)}</surname>${suffix ? `<suffix>${xmlEsc(suffix)}</suffix>` : ""}${orcidEl}</person_name>`;
}

/** Every citation carries its text; a matched DOI goes beside it, never in its
 *  place, so a wrong DOI cannot replace the reference. common4.4.2.xsd's
 *  citation_t is an xsd:all, so `<doi>` before `<unstructured_citation>` is valid. */
export type DepositReference = { raw: string; doi?: string | null; placed?: boolean; plain?: string; kind?: string | null; fields?: readonly RenderFieldSpan[] };

/** The structured elements Crossref reads beside the text (§5): only for a placed
 *  reference, and each only when the parser found it. */
function structuredCitation(r: DepositReference): string {
  if (!r.placed || !r.fields?.length) return "";
  const p = crossrefParts(r.kind, r.fields);
  const el = (tag: string, v: string | undefined) => (v ? `<${tag}>${xmlEsc(v)}</${tag}>` : "");
  return el("journal_title", p.journalTitle) + el("author", p.author) + el("volume", p.volume) + el("issue", p.issue) + el("first_page", p.firstPage) + el("cYear", p.year) + el("article_title", p.articleTitle) + el("volume_title", p.volumeTitle);
}

export const depositReference = (r: ReadReference): DepositReference => ({ raw: r.text, doi: r.doi, placed: r.placed, plain: r.plain, kind: r.kind, fields: r.fields });

/** What Crossref is sent about one reference. */
export function depositedCitation(r: DepositReference): string {
  return `${structuredCitation(r)}${r.doi ? `<doi>${xmlEsc(r.doi)}</doi>` : ""}<unstructured_citation>${xmlEsc(r.placed && r.plain ? r.plain : r.raw)}</unstructured_citation>`;
}

function citationList(refs: DepositReference[]): string {
  if (!refs.length) return "";
  const items = refs.map((r, i) => `<citation key="ref${i + 1}">${depositedCitation(r)}</citation>`).join("");
  return `<citation_list>${items}</citation_list>`;
}

/** `<journal_volume>` and `<issue>`, each left out when unknown: both are
 *  optional in `journal_issue`, but common4.4.2.xsd gives `volume` and `issue` a
 *  minLength of 1, so an empty one fails the whole batch. */
const volumeAndIssue = (volume: number | null, number: number | null): string =>
  (volume != null ? `<journal_volume><volume>${volume}</volume></journal_volume>` : "") + (number != null ? `<issue>${number}</issue>` : "");

/** Crossref's `<timestamp>` is the record's version and is compared NUMERICALLY.
 *  The DOIs OJS deposited carry 17-digit stamps (YYYYMMDDHHMMSSmmm, e.g.
 *  20260310164906000). Epoch milliseconds is 13 digits, so it always compares
 *  LOWER and Crossref refuses the record — "submitted version ... is less or
 *  equal to previously submitted version" — while still returning
 *  status="completed" for the batch, so it reads as success. */
export function crossrefTimestamp(now: Date = new Date()): string {
  const p = (n: number, width = 2) => String(n).padStart(width, "0");
  return (
    `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}` +
    `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}` +
    `${p(now.getUTCMilliseconds(), 3)}`
  );
}

export type DepositInput = {
  doi: string;
  title: string;
  /** Sent as `<subtitle>` after `<title>`; empty or whitespace-only sends none. */
  subtitle?: string | null;
  abstract?: string | null;
  authors: { name: string; orcid?: string | null; orcidAuthenticated?: boolean }[];
  year: number;
  volume: number | null;
  number: number | null;
  /**
   * Printed page range, which Crossref asks for.
   *
   * Null is correct and common: 6 of the 1,422 back-catalogue articles have no
   * range Harbour will assert, and `<pages>` is simply left out for those.
   */
  firstPage?: number | null;
  lastPage?: number | null;
  slug: string;
  license?: string | null;
  issn?: string | null;
  references?: DepositReference[];
  /** Book reviews: the reviewed work — emitted as a Crossref isReviewOf relation
   *  (needs an identifier, so only when the ISBN is recorded). */
  reviewedWork?: { title: string; isbn?: string | null } | null;
  batchId: string;
  timestamp: string;
};

/** Build a Crossref `doi_batch` deposit XML for one journal article (rich). Pure. */
export function buildCrossrefDeposit(i: DepositInput): string {
  const contributors = i.authors.map((a, idx) => personName(a.name, a.orcid, idx === 0, a.orcidAuthenticated ?? false)).join("");
  const issnVal = i.issn ?? CR_JOURNAL_ISSN;
  const issn = issnVal ? `<issn media_type="electronic">${xmlEsc(issnVal)}</issn>` : "";
  // crossref4.4.2.xsd's <titles> is title, then an optional subtitle, so the
  // subtitle follows the title inside the same element. Escaped as the title is.
  const subtitle = i.subtitle?.trim() ? `<subtitle>${xmlEsc(i.subtitle.trim())}</subtitle>` : "";
  const abstract = i.abstract ? `<jats:abstract><jats:p>${xmlEsc(i.abstract)}</jats:p></jats:abstract>` : "";
  const licenseUrl = i.license ?? JOURNAL_LICENSE;
  const license = licenseUrl
    ? `<program xmlns="http://www.crossref.org/AccessIndicators.xsd" name="AccessIndicators"><license_ref applies_to="vor">${xmlEsc(licenseUrl)}</license_ref></program>`
    : "";
  // Book reviews: relate the article to the reviewed work. Crossref's relations
  // program requires an identifier, so this is emitted only when an ISBN exists.
  const reviewOf = i.reviewedWork?.isbn
    ? `<program xmlns="http://www.crossref.org/relations.xsd"><related_item><description>${xmlEsc(i.reviewedWork.title)}</description><inter_work_relation relationship-type="isReviewOf" identifier-type="isbn">${xmlEsc(i.reviewedWork.isbn)}</inter_work_relation></related_item></program>`
    : "";
  const resource = `${BASE_URL}/journal/${i.slug}`;
  // 🛑 Verified against the real schema, not from memory: crossref4.4.2.xsd puts
  // `pages` after `publication_date`/`acceptance_date` and BEFORE publisher_item
  // and the program elements (the licence and the isReviewOf relation), so it is
  // interpolated in that position below. common4.4.2.xsd defines <pages> as
  // first_page (required), last_page?, other_pages? — and says punctuation is
  // allowed only in other_pages, which is why nothing here emits an en dash.
  // A last page is omitted rather than guessed when only the first is known.
  const pages = i.firstPage != null
    ? `<pages><first_page>${xmlEsc(String(i.firstPage))}</first_page>${i.lastPage != null ? `<last_page>${xmlEsc(String(i.lastPage))}</last_page>` : ""}</pages>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<doi_batch version="4.4.2" xmlns="http://www.crossref.org/schema/4.4.2" xmlns:jats="http://www.ncbi.nlm.nih.gov/JATS1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.crossref.org/schema/4.4.2 http://www.crossref.org/schemas/crossref4.4.2.xsd">
  <head>
    <doi_batch_id>${xmlEsc(i.batchId)}</doi_batch_id>
    <timestamp>${xmlEsc(i.timestamp)}</timestamp>
    <depositor><depositor_name>${xmlEsc(CR_DEPOSITOR_NAME)}</depositor_name><email_address>${xmlEsc(CR_DEPOSITOR_EMAIL)}</email_address></depositor>
    <registrant>${xmlEsc(CR_DEPOSITOR_NAME)}</registrant>
  </head>
  <body>
    <journal>
      <journal_metadata><full_title>${xmlEsc(JOURNAL_TITLE)}</full_title>${issn}</journal_metadata>
      <journal_issue><publication_date media_type="online"><year>${i.year}</year></publication_date>${volumeAndIssue(i.volume, i.number)}</journal_issue>
      <journal_article publication_type="full_text">
        <titles><title>${xmlEsc(i.title)}</title>${subtitle}</titles>
        <contributors>${contributors}</contributors>
        ${abstract}
        <publication_date media_type="online"><year>${i.year}</year></publication_date>
        ${pages}
        ${license}
        ${reviewOf}
        <doi_data><doi>${xmlEsc(i.doi)}</doi><resource>${xmlEsc(resource)}</resource></doi_data>
        ${citationList(i.references ?? [])}
      </journal_article>
    </journal>
  </body>
</doi_batch>`;
}

export type IssueDepositInput = {
  doi: string;
  title: string | null;
  year: number;
  volume: number | null;
  number: number | null;
  slug: string;
  issn?: string | null;
  batchId: string;
  timestamp: string;
};

/** Build a Crossref `doi_batch` registering a journal_issue's OWN DOI. Pure.
 *  Validated against crossref4.4.2.xsd: an issue-only deposit is journal_metadata
 *  plus a journal_issue carrying its own doi_data (titles, publication_date,
 *  journal_volume, issue, doi_data, in that order) and no journal_article. The
 *  resource is the issue's contents page, which is what the schema asks for. */
export function buildIssueCrossrefDeposit(i: IssueDepositInput): string {
  const issnVal = i.issn ?? CR_JOURNAL_ISSN;
  const issn = issnVal ? `<issn media_type="electronic">${xmlEsc(issnVal)}</issn>` : "";
  const titles = i.title ? `<titles><title>${xmlEsc(i.title)}</title></titles>` : "";
  const resource = `${BASE_URL}/journal/issues/${i.slug}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<doi_batch version="4.4.2" xmlns="http://www.crossref.org/schema/4.4.2" xmlns:jats="http://www.ncbi.nlm.nih.gov/JATS1" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.crossref.org/schema/4.4.2 http://www.crossref.org/schemas/crossref4.4.2.xsd">
  <head>
    <doi_batch_id>${xmlEsc(i.batchId)}</doi_batch_id>
    <timestamp>${xmlEsc(i.timestamp)}</timestamp>
    <depositor><depositor_name>${xmlEsc(CR_DEPOSITOR_NAME)}</depositor_name><email_address>${xmlEsc(CR_DEPOSITOR_EMAIL)}</email_address></depositor>
    <registrant>${xmlEsc(CR_DEPOSITOR_NAME)}</registrant>
  </head>
  <body>
    <journal>
      <journal_metadata><full_title>${xmlEsc(JOURNAL_TITLE)}</full_title>${issn}</journal_metadata>
      <journal_issue>
        ${titles}
        <publication_date media_type="online"><year>${i.year}</year></publication_date>
        ${volumeAndIssue(i.volume, i.number)}
        <doi_data><doi>${xmlEsc(i.doi)}</doi><resource>${xmlEsc(resource)}</resource></doi_data>
      </journal_issue>
    </journal>
  </body>
</doi_batch>`;
}

// --- DB-backed operations ---

/** POST a Crossref doi_batch deposit. ok, or a failure detail the caller records.
 *  Throws only on a network error (callers wrap). Shared by article + issue. */
async function crossrefDeposit(xml: string, filename: string): Promise<{ ok: true } | { ok: false; detail: string }> {
  // Field names and endpoint are the v2 deposit API's, which is what OJS uses
  // and what the live prefix accepts. The older doi.crossref.org/servlet/deposit
  // with login_id/login_passwd/fname answers "FAILURE ... cannot assume
  // specified role", which reads like a permissions problem and is not.
  const form = new FormData();
  form.append("usr", CR_USER!);
  form.append("pwd", CR_PASS!);
  form.append("operation", "doMDUpload");
  form.append("mdFile", new Blob([xml], { type: "application/xml" }), filename);
  // Bounded, because the DOI queues run one job at a time (services/jobs.ts): a
  // Crossref that never answers would stop every deposit and poll behind it. A
  // timeout throws, which the callers already record as a failed deposit.
  const res = await fetch(CR_DEPOSIT_URL, { method: "POST", body: form, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) return { ok: false, detail: `Crossref ${res.status}: ${(await res.text().catch(() => "")).slice(0, 500)}` };
  return { ok: true };
}

/** Poll Crossref for a batch's outcome. Throws only on a network error. Shared. */
async function crossrefPoll(batchId: string): Promise<{ status: "registered" | "submitted" | "error"; detail?: string }> {
  const url = `${CR_STATUS_URL}?usr=${encodeURIComponent(CR_USER!)}&pwd=${encodeURIComponent(CR_PASS!)}&doi_batch_id=${encodeURIComponent(batchId)}&type=result`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  const body = await res.text();
  if (/status="completed"/i.test(body) && /record_diagnostic[^>]*status="Success"/i.test(body)) return { status: "registered" };
  if (/status="Failure"/i.test(body)) {
    const msg = (body.match(/<msg>(.*?)<\/msg>/s)?.[1] ?? "Crossref reported a failure").slice(0, 500);
    return { status: "error", detail: msg };
  }
  return { status: "submitted", detail: "still processing" };
}

async function articleBundle(id: string, from: DbOrTx = db) {
  const [art] = await from.select().from(journalArticles).where(eq(journalArticles.id, id)).limit(1);
  if (!art) return null;
  const issue = art.issueId ? (await from.select().from(journalIssues).where(eq(journalIssues.id, art.issueId)).limit(1))[0] : undefined;
  const authors = await from
    // Crossref takes the name as published, so a byline printed under an
    // earlier name deposits that name.
    .select({ name: bylineName, orcid: journalAuthors.orcid, orcidAuthenticated: journalAuthors.orcidAuthenticated })
    .from(articleAuthors)
    .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
    .where(eq(articleAuthors.articleId, id))
    .orderBy(asc(articleAuthors.position));
  const refs: DepositReference[] = (await readReferences(from, id)).map(depositReference);
  return { art, issue, authors, refs };
}

async function doiTaken(doi: string, exceptId: string): Promise<boolean> {
  const [r] = await db.select({ id: journalArticles.id }).from(journalArticles).where(and(eq(journalArticles.doi, doi), ne(journalArticles.id, exceptId))).limit(1);
  return Boolean(r);
}

/** Assign a DOI (idempotent; readable suffix; bumps the sequence past collisions). */
export async function assignDoi(actor: Actor, articleId: string): Promise<{ doi: string }> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(articleId)) throw new ServiceError("not_found", "Article not found");
  const data = await articleBundle(articleId);
  if (!data) throw new ServiceError("not_found", "Article not found");
  if (data.art.doi) return { doi: data.art.doi };

  let seq = 1;
  if (data.art.issueId) {
    // Running order, so ea.38.1.001 is the article printed first. Never
    // publishedAt then title: every article in an issue shares the issue's date,
    // so that falls through to alphabetical, and a suffix that looks positional
    // and is not misleads whoever reads it later. A DOI is permanent once
    // deposited, so this order must not change.
    //
    // firstPage comes from the JATS. Postgres sorts NULLS LAST on ASC, so an
    // article with no page number lands at the end rather than claiming .001.
    //
    // sourceRef breaks the tie because firstPage is NOT unique: book reviews
    // share a page — one ends and the next begins mid-page, and both record it.
    // For a pipeline import sourceRef is `pipeline:<vol>.<no>:<NN>` where NN is
    // the zero-padded running order, so it sorts correctly as a string. Title is
    // the last resort for the all-null issue that should not exist.
    const siblings = await db
      .select({ id: journalArticles.id })
      .from(journalArticles)
      .where(eq(journalArticles.issueId, data.art.issueId))
      .orderBy(asc(journalArticles.firstPage), asc(journalArticles.sourceRef), asc(journalArticles.title));
    const idx = siblings.findIndex((s) => s.id === articleId);
    seq = idx >= 0 ? idx + 1 : 1;
  }
  let doi = fullDoi(DOI_PREFIX, doiSuffix(data.issue?.volume ?? null, data.issue?.number ?? null, seq));
  // Collision-safe: a DOI is permanent once registered, so never reuse a suffix.
  // The journal_articles_doi_unique index is the real guard; on a concurrent race
  // the UPDATE throws 23505 and we re-mint past the taken suffix and retry.
  await withUniqueRetry(async () => {
    while (await doiTaken(doi, articleId)) {
      seq += 1;
      doi = fullDoi(DOI_PREFIX, doiSuffix(data.issue?.volume ?? null, data.issue?.number ?? null, seq));
    }
    await db.update(journalArticles).set({ doi, doiStatus: "assigned" }).where(eq(journalArticles.id, articleId));
  });
  return { doi };
}

export type SubmitResult =
  | { ok: true; doi: string; batchId: string }
  | { ok: false; reason: "not_configured"; doi: string }
  | { ok: false; reason: "no_doi" | "undated" | "error"; detail?: string };

/** Deposit an article's DOI to Crossref → status `submitted` (async; confirm with
 *  checkDoiStatus). Dormant until depositor creds are set. */
export async function submitDoi(actor: Actor, articleId: string): Promise<SubmitResult> {
  assertSection(actor, "journal", "write");
  // 🛑 An article with no published date is a draft: it goes to Crossref only
  // once it is dated, never with a guessed year.
  if (!UUID_RE.test(articleId)) return { ok: false, reason: "error", detail: "article not found" };
  const [dated] = await db.select({ publishedAt: journalArticles.publishedAt }).from(journalArticles).where(eq(journalArticles.id, articleId)).limit(1);
  if (!dated) return { ok: false, reason: "error", detail: "article not found" };
  if (!dated.publishedAt) return { ok: false, reason: "undated" };
  const { doi } = await assignDoi(actor, articleId);
  if (!doi) return { ok: false, reason: "no_doi" };
  if (!isCrossrefConfigured()) return { ok: false, reason: "not_configured", doi };

  const data = await articleBundle(articleId);
  if (data && !data.art.publishedAt) return { ok: false, reason: "undated" };
  if (!data) return { ok: false, reason: "error", detail: "article vanished" };
  const stamp = crossrefTimestamp();
  const batchId = `sea-${articleId}-${stamp}`;
  const depositOf = (d: NonNullable<typeof data>) => buildCrossrefDeposit({
    doi,
    title: d.art.title,
    subtitle: d.art.subtitle,
    abstract: d.art.abstract,
    authors: d.authors,
    year: d.art.publishedAt!.getUTCFullYear(),
    volume: d.issue?.volume ?? null,
    number: d.issue?.number ?? null,
    // The stored range is already the vetted one — usablePages() refused the ten
    // impossible ranges at backfill/import time — so it goes out as it stands.
    firstPage: d.art.firstPage,
    lastPage: d.art.lastPage,
    slug: d.art.slug,
    license: d.art.license,
    references: d.refs,
    reviewedWork: d.art.reviewedWorkTitle ? { title: d.art.reviewedWorkTitle, isbn: d.art.reviewedWorkIsbn } : null,
    batchId,
    timestamp: stamp,
  });
  const deposit = depositOf(data);
  const dep = await crossrefDeposit(deposit, `${articleId}.xml`).catch((e) => ({ ok: false as const, detail: e instanceof Error ? e.message : "deposit failed" }));
  if (!dep.ok) {
    await db.update(journalArticles).set({ doiStatus: "error", doiError: dep.detail }).where(eq(journalArticles.id, articleId));
    return { ok: false, reason: "error", detail: dep.detail };
  }
  // The send can take a minute, and a change made during it is not in what went.
  // Read again under the row's lock: if the record would now read otherwise, it
  // is `stale`, never `submitted`, so it is not later confirmed as registered.
  await db.transaction(async (tx) => {
    await tx.select({ id: journalArticles.id }).from(journalArticles).where(eq(journalArticles.id, articleId)).for("update");
    const now = await articleBundle(articleId, tx);
    const doiStatus = now?.art.publishedAt && depositOf(now) === deposit ? ("submitted" as const) : ("stale" as const);
    await tx.update(journalArticles).set({ doiStatus, doiBatchId: batchId, doiSubmittedAt: new Date(), doiError: null }).where(eq(journalArticles.id, articleId));
  });
  return { ok: true, doi, batchId };
}

export type CheckResult = { status: "registered" | "submitted" | "error" | "unknown"; detail?: string };

/** Poll Crossref for a submitted DOI's outcome → registered / error. Dormant. */
export async function checkDoiStatus(actor: Actor, articleId: string): Promise<CheckResult> {
  assertSection(actor, "journal", "write");
  const [art] = await db.select().from(journalArticles).where(eq(journalArticles.id, articleId)).limit(1);
  if (!art || !art.doiBatchId) return { status: "unknown", detail: "nothing submitted" };
  // The article changed after this deposit was sent: what Crossref registered
  // is the older record, so the DOI still needs depositing again.
  const notStale = or(isNull(journalArticles.doiStatus), ne(journalArticles.doiStatus, "stale"));
  // And only the batch that was asked about: one sent since has its own answer.
  const polled = and(eq(journalArticles.id, articleId), eq(journalArticles.doiBatchId, art.doiBatchId));
  if (!isCrossrefConfigured()) return { status: "submitted", detail: "Crossref not configured" };
  try {
    const out = await crossrefPoll(art.doiBatchId);
    if (out.status === "registered") {
      await db.update(journalArticles).set({ doiStatus: "registered", doiRegisteredAt: new Date(), doiError: null }).where(and(polled, notStale));
      return { status: "registered" };
    }
    if (out.status === "error") {
      await db.update(journalArticles).set({ doiStatus: "error", doiError: out.detail ?? null }).where(polled);
      return { status: "error", detail: out.detail };
    }
    return { status: "submitted", detail: out.detail };
  } catch (e) {
    return { status: "error", detail: e instanceof Error ? e.message : "status check failed" };
  }
}

// ── Cut-over mass re-deposit (durable, on pg-boss) ──────────────────────────
// At cut-over every imported DOI, each article's and each issue's own, must be
// re-deposited so its resource URL points at newsite. That's hundreds of async
// Crossref calls — exactly what the job runner is for. markImportedDoisStale
// flags them; redepositAllStale enqueues one durable, retrying deposit job each;
// the worker bodies (runDoiDeposit / runDoiStatusCheck) run under the triggering
// admin's authority. All dormant until the Crossref depositor creds are set.

const REDEPOSIT_STATUSES = ["stale", "assigned", "error"] as const; // a DOI exists but isn't registered with a current URL
const MAX_DOI_CHECKS = 6; // ~poll up to 6 times before giving up on confirmation

/** Every DOI that needs (re)depositing: the articles' and the issues' own. An
 *  OJS issue with no DOI here is not one of them: OJS holds that one. */
async function doisNeedingDeposit(): Promise<{ articles: string[]; issues: string[] }> {
  const arts = await db
    .select({ id: journalArticles.id })
    .from(journalArticles)
    .where(and(isNotNull(journalArticles.doi), isNotNull(journalArticles.publishedAt), inArray(journalArticles.doiStatus, [...REDEPOSIT_STATUSES])));
  const issues = await db
    .select({ id: journalIssues.id })
    .from(journalIssues)
    .where(and(isNotNull(journalIssues.doi), isNotNull(journalIssues.publishedAt), inArray(journalIssues.doiStatus, [...REDEPOSIT_STATUSES])));
  return { articles: arts.map((a) => a.id), issues: issues.map((i) => i.id) };
}

// Reconstruct the triggering admin's authority inside a job (the trigger was
// authorised; jobs carry the member id, not a live session).
async function actorFromMember(memberId: string): Promise<Actor | null> {
  if (!UUID_RE.test(memberId)) return null;
  return actorById(memberId);
}

/** Flag every registered DOI, the articles' and the issues' own, as needing
 *  re-deposit (the cut-over: resource URLs move to newsite). Returns how many of
 *  each were marked. */
export async function markImportedDoisStale(actor: Actor): Promise<{ articles: number; issues: number }> {
  assertSection(actor, "journal", "write");
  const arts = await db
    .update(journalArticles)
    .set({ doiStatus: "stale" })
    .where(and(isNotNull(journalArticles.doi), inArray(journalArticles.doiStatus, ["registered", "submitted"])))
    .returning({ id: journalArticles.id });
  const issues = await db
    .update(journalIssues)
    .set({ doiStatus: "stale" })
    .where(and(isNotNull(journalIssues.doi), inArray(journalIssues.doiStatus, ["registered", "submitted"])))
    .returning({ id: journalIssues.id });
  return { articles: arts.length, issues: issues.length };
}

/** How many article and issue DOIs need a (re)deposit, for the dry run. */
export async function countDoisNeedingDeposit(actor: Actor): Promise<{ articles: number; issues: number }> {
  assertSection(actor, "journal", "read");
  const { articles, issues } = await doisNeedingDeposit();
  return { articles: articles.length, issues: issues.length };
}

/** Enqueue a durable deposit job for every article and issue DOI that needs
 *  (re)depositing. Refuses while Crossref is dormant — this is a keys-on cut-over
 *  operation, so we don't flood the queue with no-op jobs. Returns how many were
 *  queued. */
export async function redepositAllStale(actor: Actor): Promise<{ configured: boolean; queued: number }> {
  assertSection(actor, "journal", "write");
  const byMemberId = actor?.id;
  if (!byMemberId) throw new ServiceError("forbidden", "Sign in to re-deposit DOIs.");
  if (!isCrossrefConfigured()) return { configured: false, queued: 0 };
  const { articles, issues } = await doisNeedingDeposit();
  const targets: DoiTarget[] = [...articles.map((articleId) => ({ articleId })), ...issues.map((issueId) => ({ issueId }))];
  const { enqueueDoiDeposit } = await import("./jobs.js");
  for (const t of targets) await enqueueDoiDeposit(t, byMemberId);
  return { configured: true, queued: targets.length };
}

/** What one deposit job is for: an article's DOI, or an issue's own. */
export type DoiTarget = { articleId: string } | { issueId: string };

/** pg-boss worker: deposit one DOI. not_configured → complete (dormant, nothing
 *  to retry); a real failure throws so pg-boss retries with backoff; a success
 *  queues a delayed status poll. An issue the service refuses (gone, or its DOI
 *  is OJS's) completes too: retrying would be refused the same way. */
export async function runDoiDeposit(target: DoiTarget, byMemberId: string): Promise<void> {
  const actor = await actorFromMember(byMemberId);
  if (!actor) return; // triggering admin gone — don't deposit under no authority
  const res =
    "issueId" in target
      ? await submitIssueOwnDoi(actor, target.issueId).catch((e: unknown) => {
          if (e instanceof ServiceError) return null;
          throw e;
        })
      : await submitDoi(actor, target.articleId);
  if (!res) return;
  if (res.ok) {
    const { enqueueDoiStatusCheck } = await import("./jobs.js");
    await enqueueDoiStatusCheck(target, byMemberId, 1, 5 * 60); // poll in ~5 min
    return;
  }
  if (res.reason === "not_configured" || res.reason === "no_doi" || res.reason === "undated") return; // nothing to retry
  throw new Error(`DOI deposit failed for ${JSON.stringify(target)}: ${res.detail ?? res.reason}`); // retryable
}

/** pg-boss worker: poll a submitted DOI; re-queue (bounded) while still in flight. */
export async function runDoiStatusCheck(target: DoiTarget, byMemberId: string, attempt: number): Promise<void> {
  const actor = await actorFromMember(byMemberId);
  if (!actor) return;
  const res = "issueId" in target ? await checkIssueOwnDoi(actor, target.issueId) : await checkDoiStatus(actor, target.articleId);
  if (res.status === "submitted" && attempt < MAX_DOI_CHECKS) {
    const { enqueueDoiStatusCheck } = await import("./jobs.js");
    await enqueueDoiStatusCheck(target, byMemberId, attempt + 1, 10 * 60); // back off ~10 min
  }
}

// --- Deposit on publish ---
// Publishing an issue queues a deposit for every article in it and for the issue
// itself. Replacing an article's PDF queues that article; saving an article or an
// issue that already has a DOI queues it again, so Crossref follows the record.
// Each job mints a missing DOI, deposits when Crossref is configured, and retries
// with backoff. These never throw: a deposit that cannot be queued must not undo
// the publish or the save that asked for it.

async function queueDeposits(byMemberId: string | undefined, targets: () => Promise<DoiTarget[]>): Promise<number> {
  if (!byMemberId) return 0;
  try {
    const list = await targets();
    const { enqueueDoiDeposit } = await import("./jobs.js");
    for (const t of list) await enqueueDoiDeposit(t, byMemberId);
    return list.length;
  } catch (e) {
    console.error("[doi] could not queue a deposit:", e);
    return 0;
  }
}

/** Queue every DOI a newly published issue carries: its articles' and its own.
 *  An OJS issue with no DOI here is skipped; OJS holds that one. */
export async function depositPublishedIssue(actor: Actor, issueId: string): Promise<{ queued: number }> {
  assertSection(actor, "journal", "write");
  const queued = await queueDeposits(actor?.id, async () => {
    const [iss] = await db.select({ sourceRef: journalIssues.sourceRef, doi: journalIssues.doi }).from(journalIssues).where(eq(journalIssues.id, issueId)).limit(1);
    if (!iss) return [];
    const arts = await db
      .select({ id: journalArticles.id })
      .from(journalArticles)
      .where(and(eq(journalArticles.issueId, issueId), isNotNull(journalArticles.publishedAt)));
    const targets: DoiTarget[] = arts.map((a) => ({ articleId: a.id }));
    if (iss.doi || !isOjsBornIssue(iss.sourceRef)) targets.push({ issueId });
    return targets;
  });
  return { queued };
}

/** Queue one article's deposit. `mint` (a new or replaced PDF) assigns a DOI if
 *  it has none; a plain save only re-deposits one that exists. Needs an issue
 *  (the DOI and the deposit both carry its volume and number) and a published
 *  date (the deposit's year). */
export async function depositArticle(actor: Actor, articleId: string, opts: { mint?: boolean } = {}): Promise<void> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(articleId)) return;
  await queueDeposits(actor?.id, async () => {
    const [art] = await db
      .select({ doi: journalArticles.doi, issueId: journalArticles.issueId, publishedAt: journalArticles.publishedAt })
      .from(journalArticles)
      .where(eq(journalArticles.id, articleId))
      .limit(1);
    // An undated article is a draft: nothing goes to Crossref until it has a date.
    return art?.issueId && art.publishedAt && (art.doi || opts.mint) ? [{ articleId }] : [];
  });
}

/** Queue the issue's own DOI again after a save, when it has one and a
 *  published date. */
export async function depositIssue(actor: Actor, issueId: string): Promise<void> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(issueId)) return;
  await queueDeposits(actor?.id, async () => {
    const [iss] = await db.select({ doi: journalIssues.doi, publishedAt: journalIssues.publishedAt }).from(journalIssues).where(eq(journalIssues.id, issueId)).limit(1);
    return iss?.doi && iss.publishedAt ? [{ issueId }] : [];
  });
}

// --- The issue's OWN DOI (a journal_issue DOI, distinct from its articles' DOIs).
//     Same lifecycle + Crossref path. ---

async function issueDoiTaken(doi: string, exceptId: string): Promise<boolean> {
  const [r] = await db.select({ id: journalIssues.id }).from(journalIssues).where(and(eq(journalIssues.doi, doi), ne(journalIssues.id, exceptId))).limit(1);
  return Boolean(r);
}

/** Assign the issue's own DOI (idempotent; suffix `ea.{vol}.{num}`; collision-safe). */
export async function assignIssueOwnDoi(actor: Actor, issueId: string): Promise<{ doi: string }> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(issueId)) throw new ServiceError("not_found", "Issue not found");
  const [iss] = await db.select().from(journalIssues).where(eq(journalIssues.id, issueId)).limit(1);
  if (!iss) throw new ServiceError("not_found", "Issue not found");
  if (iss.doi) return { doi: iss.doi };

  // 🛑 AN OJS-BORN ISSUE'S DOI IS OJS'S TO MINT, AND A BLANK HERE DOES NOT MEAN
  // THERE ISN'T ONE. Every issue in the archive came from OJS, which mints and
  // deposits an issue DOI of its own; Harbour learns them from a one-off
  // backfill (scripts/migrate/backfill-ojs-issue-meta.sh), so anything OJS
  // published after that run is blank here and registered there. Minting would
  // put a second DOI for the issue under the Society's own prefix, and a DOI
  // is permanent.
  //
  // So: refuse, and re-run the backfill instead. The block is on OJS provenance
  // alone — an issue published through the pipeline carries `pipeline:<v>.<n>`
  // and mints here normally.
  if (isOjsBornIssue(iss.sourceRef)) {
    throw new ServiceError("invalid", "This issue came from OJS, which mints its own issue DOI. Assigning one here would duplicate a DOI that already exists.");
  }

  const base = issueDoiSuffix(iss.volume, iss.number);
  let doi = fullDoi(DOI_PREFIX, base);
  // Two issues sharing a volume/number would collide; a DOI is permanent once
  // registered, so disambiguate rather than reuse.
  let n = 1;
  // journal_issues_doi_unique is the arbiter; re-mint + retry on a concurrent race.
  await withUniqueRetry(async () => {
    while (await issueDoiTaken(doi, issueId)) {
      n += 1;
      doi = fullDoi(DOI_PREFIX, `${base}-${n}`);
    }
    await db.update(journalIssues).set({ doi, doiStatus: "assigned" }).where(eq(journalIssues.id, issueId));
  });
  return { doi };
}

/** Deposit the issue's own DOI to Crossref → `submitted` (async; confirm with
 *  checkIssueOwnDoi). Dormant until depositor creds are set. */
export async function submitIssueOwnDoi(actor: Actor, issueId: string): Promise<SubmitResult> {
  assertSection(actor, "journal", "write");
  // An issue with no published date goes to Crossref only once it is dated.
  if (UUID_RE.test(issueId)) {
    const [dated] = await db.select({ publishedAt: journalIssues.publishedAt }).from(journalIssues).where(eq(journalIssues.id, issueId)).limit(1);
    if (dated && !dated.publishedAt) return { ok: false, reason: "undated" };
  }
  const { doi } = await assignIssueOwnDoi(actor, issueId);
  if (!doi) return { ok: false, reason: "no_doi" };
  if (!isCrossrefConfigured()) return { ok: false, reason: "not_configured", doi };
  const [iss] = await db.select().from(journalIssues).where(eq(journalIssues.id, issueId)).limit(1);
  if (!iss) return { ok: false, reason: "error", detail: "issue vanished" };
  if (!iss.publishedAt) return { ok: false, reason: "undated" };
  const stamp = crossrefTimestamp();
  const batchId = `sea-issue-${issueId}-${stamp}`;
  const depositOf = (i: typeof iss) =>
    buildIssueCrossrefDeposit({
      doi,
      title: i.title,
      year: i.publishedAt!.getUTCFullYear(),
      volume: i.volume,
      number: i.number,
      slug: i.slug,
      batchId,
      timestamp: stamp,
    });
  const deposit = depositOf(iss);
  const dep = await crossrefDeposit(deposit, `issue-${issueId}.xml`).catch((e) => ({ ok: false as const, detail: e instanceof Error ? e.message : "deposit failed" }));
  if (!dep.ok) {
    await db.update(journalIssues).set({ doiStatus: "error", doiError: dep.detail }).where(eq(journalIssues.id, issueId));
    return { ok: false, reason: "error", detail: dep.detail };
  }
  // As the article's: an issue changed during the send is `stale`.
  await db.transaction(async (tx) => {
    const [now] = await tx.select().from(journalIssues).where(eq(journalIssues.id, issueId)).for("update");
    const doiStatus = now?.publishedAt && depositOf(now) === deposit ? ("submitted" as const) : ("stale" as const);
    await tx.update(journalIssues).set({ doiStatus, doiBatchId: batchId, doiSubmittedAt: new Date(), doiError: null }).where(eq(journalIssues.id, issueId));
  });
  return { ok: true, doi, batchId };
}

/** Poll Crossref for the issue DOI's outcome → registered / error. Dormant. */
export async function checkIssueOwnDoi(actor: Actor, issueId: string): Promise<CheckResult> {
  assertSection(actor, "journal", "write");
  const [iss] = await db.select().from(journalIssues).where(eq(journalIssues.id, issueId)).limit(1);
  if (!iss || !iss.doiBatchId) return { status: "unknown", detail: "nothing submitted" };
  if (!isCrossrefConfigured()) return { status: "submitted", detail: "Crossref not configured" };
  try {
    const polled = and(eq(journalIssues.id, issueId), eq(journalIssues.doiBatchId, iss.doiBatchId));
    const out = await crossrefPoll(iss.doiBatchId);
    if (out.status === "registered") {
      await db.update(journalIssues).set({ doiStatus: "registered", doiRegisteredAt: new Date(), doiError: null }).where(and(polled, or(isNull(journalIssues.doiStatus), ne(journalIssues.doiStatus, "stale"))));
      return { status: "registered" };
    }
    if (out.status === "error") {
      await db.update(journalIssues).set({ doiStatus: "error", doiError: out.detail ?? null }).where(polled);
      return { status: "error", detail: out.detail };
    }
    return { status: "submitted", detail: out.detail };
  } catch (e) {
    return { status: "error", detail: e instanceof Error ? e.message : "status check failed" };
  }
}
