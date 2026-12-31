import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";

import { db } from "../db/client.js";
import { JOURNAL_ISSN_ONLINE, JOURNAL_TITLE, ORG_CONTACT_EMAIL, ORG_DOMAIN, ORG_NAME } from "../lib/org.js";
import { articleAuthors, journalArticles, journalAuthors, journalIssues } from "../db/schema/index.js";
import { bylineName } from "./article-byline.js";

// OAI-PMH 2.0 provider for the journal — the metadata-harvesting interface OJS
// gave us, reimplemented here (D4 folded OJS in). Exposes Dublin Core (oai_dc)
// for every PUBLISHED article (metadata is open even for paywalled full text).
// Spec: https://www.openarchives.org/OAI/openarchivesprotocol.html
//
// The builders are pure (unit-tested); the route fetches data and dispatches.
// Identity (domain / title / ISSN / publisher / contact) comes from lib/org so
// the feed can't drift from the DOI deposit.

const REPO_ID = ORG_DOMAIN; // repositoryIdentifier (oai-identifier scheme)
const PUBLISHER = ORG_NAME;
const ISSN = JOURNAL_ISSN_ONLINE;
const ADMIN_EMAIL = ORG_CONTACT_EMAIL;

export const OAI_VERBS = ["Identify", "ListMetadataFormats", "ListSets", "ListIdentifiers", "ListRecords", "GetRecord"] as const;
export type OaiVerb = (typeof OAI_VERBS)[number];

export type OaiArticle = {
  slug: string;
  title: string;
  abstract: string | null;
  doi: string | null;
  datestamp: Date;
  year: number | null;
  authors: string[];
  volume: number | null;
  number: number | null;
};

const xmlEsc = (s: string | null | undefined): string =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** OAI datestamp — UTC, seconds granularity (matches the Identify declaration). */
export const oaiDatestamp = (d: Date): string => `${d.toISOString().slice(0, 19)}Z`;

export const oaiIdentifier = (slug: string): string => `oai:${REPO_ID}:${slug}`;
/** Pull the slug back out of an oai:domain:slug identifier (null if it doesn't match). */
export const slugFromOaiId = (id: string): string | null => {
  const prefix = `oai:${REPO_ID}:`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : null;
};

// ── Data ────────────────────────────────────────────────────────────────────

const ARTICLE_COLS = {
  id: journalArticles.id,
  slug: journalArticles.slug,
  title: journalArticles.title,
  abstract: journalArticles.abstract,
  doi: journalArticles.doi,
  publishedAt: journalArticles.publishedAt,
  volume: journalIssues.volume,
  number: journalIssues.number,
};

type ArticleRow = { id: string; slug: string; title: string; abstract: string | null; doi: string | null; publishedAt: Date | null; volume: number | null; number: number | null };

/** Every row's authors in one query: a full list is the whole journal. */
async function withAuthors(rows: ArticleRow[]): Promise<OaiArticle[]> {
  if (!rows.length) return [];
  const authors = new Map<string, string[]>(rows.map((r) => [r.id, []]));
  const credits = await db
    .select({ articleId: articleAuthors.articleId, name: bylineName })
    .from(articleAuthors)
    .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
    .innerJoin(journalArticles, eq(journalArticles.id, articleAuthors.articleId))
    .where(inArray(articleAuthors.articleId, [...authors.keys()]))
    .orderBy(asc(articleAuthors.position));
  for (const c of credits) authors.get(c.articleId)!.push(c.name);
  return rows.map((r) => {
    const datestamp = r.publishedAt ?? new Date(0);
    return { slug: r.slug, title: r.title, abstract: r.abstract, doi: r.doi, datestamp, year: r.publishedAt?.getUTCFullYear() ?? null, authors: authors.get(r.id)!, volume: r.volume, number: r.number };
  });
}

/** Published articles, optionally within a [from, until] datestamp window. */
export async function oaiListArticles(opts: { from?: Date; until?: Date } = {}): Promise<OaiArticle[]> {
  // Published only. 🛑 NOT `isNotNull` — a future date is not null, and the
  // importer stamps the issue's own (possibly future) date on every article, so
  // that let harvesters take a scheduled issue. Matches `articleIsPublic()` in
  // services/journal.ts; the two must stay in step.
  const conds = [lte(journalArticles.publishedAt, new Date())];
  if (opts.from) conds.push(gte(journalArticles.publishedAt, opts.from));
  if (opts.until) conds.push(lte(journalArticles.publishedAt, opts.until));
  const rows = await db
    .select(ARTICLE_COLS)
    .from(journalArticles)
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(and(...conds))
    .orderBy(desc(journalArticles.publishedAt));
  return withAuthors(rows);
}

/** One published article by slug (from a GetRecord identifier), or null. */
export async function oaiGetArticle(slug: string): Promise<OaiArticle | null> {
  const rows = await db
    .select(ARTICLE_COLS)
    .from(journalArticles)
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(and(eq(journalArticles.slug, slug), lte(journalArticles.publishedAt, new Date())))
    .limit(1);
  if (!rows.length) return null;
  return (await withAuthors(rows))[0] ?? null;
}

/** The earliest datestamp the repository can offer (for Identify). */
export async function oaiEarliestDatestamp(): Promise<Date> {
  const [row] = await db
    .select({ d: journalArticles.publishedAt })
    .from(journalArticles)
    .where(lte(journalArticles.publishedAt, new Date()))
    .orderBy(asc(journalArticles.publishedAt))
    .limit(1);
  return row?.d ?? new Date("2000-01-01T00:00:00Z");
}

// ── XML builders (pure) ───────────────────────────────────────────────────────

export type OaiContext = { baseUrl: string; responseDate: string; requestArgs: Record<string, string> };

function requestEl(ctx: OaiContext): string {
  const attrs = Object.entries(ctx.requestArgs)
    .map(([k, v]) => `${xmlEsc(k)}="${xmlEsc(v)}"`)
    .join(" ");
  return `<request${attrs ? ` ${attrs}` : ""}>${xmlEsc(ctx.baseUrl)}/oai</request>`;
}

function envelope(ctx: OaiContext, inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<OAI-PMH xmlns="http://www.openarchives.org/OAI/2.0/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.openarchives.org/OAI/2.0/ http://www.openarchives.org/OAI/2.0/OAI-PMH.xsd">
  <responseDate>${ctx.responseDate}</responseDate>
  ${requestEl(ctx)}
  ${inner}
</OAI-PMH>`;
}

/** An OAI error response (badVerb, badArgument, cannotDisseminateFormat, …). */
export function oaiError(ctx: OaiContext, code: string, message: string): string {
  // On an error the request element echoes no args except the verb (per spec).
  return envelope(ctx, `<error code="${xmlEsc(code)}">${xmlEsc(message)}</error>`);
}

export function oaiIdentify(ctx: OaiContext, opts: { earliest: Date }): string {
  return envelope(
    ctx,
    `<Identify>
    <repositoryName>${xmlEsc(JOURNAL_TITLE)} — ${xmlEsc(PUBLISHER)}</repositoryName>
    <baseURL>${xmlEsc(ctx.baseUrl)}/oai</baseURL>
    <protocolVersion>2.0</protocolVersion>
    <adminEmail>${xmlEsc(ADMIN_EMAIL)}</adminEmail>
    <earliestDatestamp>${oaiDatestamp(opts.earliest)}</earliestDatestamp>
    <deletedRecord>no</deletedRecord>
    <granularity>YYYY-MM-DDThh:mm:ssZ</granularity>
    <description>
      <oai-identifier xmlns="http://www.openarchives.org/OAI/2.0/oai-identifier" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.openarchives.org/OAI/2.0/oai-identifier http://www.openarchives.org/OAI/2.0/oai-identifier.xsd">
        <scheme>oai</scheme>
        <repositoryIdentifier>${REPO_ID}</repositoryIdentifier>
        <delimiter>:</delimiter>
        <sampleIdentifier>${oaiIdentifier("sample-article-slug")}</sampleIdentifier>
      </oai-identifier>
    </description>
  </Identify>`,
  );
}

export function oaiListMetadataFormats(ctx: OaiContext): string {
  return envelope(
    ctx,
    `<ListMetadataFormats>
    <metadataFormat>
      <metadataPrefix>oai_dc</metadataPrefix>
      <schema>http://www.openarchives.org/OAI/2.0/oai_dc.xsd</schema>
      <metadataNamespace>http://www.openarchives.org/OAI/2.0/oai_dc/</metadataNamespace>
    </metadataFormat>
  </ListMetadataFormats>`,
  );
}

function headerXml(a: OaiArticle): string {
  return `<header>
        <identifier>${oaiIdentifier(a.slug)}</identifier>
        <datestamp>${oaiDatestamp(a.datestamp)}</datestamp>
      </header>`;
}

function dcMetadata(a: OaiArticle, baseUrl: string): string {
  const creators = a.authors.map((n) => `        <dc:creator>${xmlEsc(n)}</dc:creator>`).join("\n");
  const source = `${JOURNAL_TITLE}${a.volume != null ? `; Vol ${a.volume}${a.number != null ? ` No ${a.number}` : ""}` : ""}`;
  const doiId = a.doi ? `\n        <dc:identifier>https://doi.org/${xmlEsc(a.doi)}</dc:identifier>` : "";
  const desc = a.abstract ? `\n        <dc:description>${xmlEsc(a.abstract)}</dc:description>` : "";
  const date = a.year != null ? `\n        <dc:date>${a.year}</dc:date>` : "";
  return `<metadata>
      <oai_dc:dc xmlns:oai_dc="http://www.openarchives.org/OAI/2.0/oai_dc/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.openarchives.org/OAI/2.0/oai_dc/ http://www.openarchives.org/OAI/2.0/oai_dc.xsd">
        <dc:title>${xmlEsc(a.title)}</dc:title>
${creators}${desc}
        <dc:publisher>${xmlEsc(PUBLISHER)}</dc:publisher>${date}
        <dc:type>text</dc:type>
        <dc:identifier>${xmlEsc(baseUrl)}/journal/${xmlEsc(a.slug)}</dc:identifier>${doiId}
        <dc:source>${xmlEsc(source)}</dc:source>
        <dc:language>en</dc:language>
        <dc:relation>ISSN ${ISSN}</dc:relation>
      </oai_dc:dc>
    </metadata>`;
}

function recordXml(a: OaiArticle, baseUrl: string): string {
  return `<record>
      ${headerXml(a)}
      ${dcMetadata(a, baseUrl)}
    </record>`;
}

export function oaiGetRecord(ctx: OaiContext, a: OaiArticle): string {
  return envelope(ctx, `<GetRecord>\n    ${recordXml(a, ctx.baseUrl)}\n  </GetRecord>`);
}

export function oaiListRecords(ctx: OaiContext, articles: OaiArticle[]): string {
  return envelope(ctx, `<ListRecords>\n    ${articles.map((a) => recordXml(a, ctx.baseUrl)).join("\n    ")}\n  </ListRecords>`);
}

export function oaiListIdentifiers(ctx: OaiContext, articles: OaiArticle[]): string {
  return envelope(ctx, `<ListIdentifiers>\n    ${articles.map((a) => headerXml(a)).join("\n    ")}\n  </ListIdentifiers>`);
}
