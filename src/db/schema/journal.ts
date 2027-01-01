import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { members } from "./members.js";
import { emailCampaigns } from "./email.js";

/** Postgres `tsvector`. drizzle has no built-in for it; the archive search never
 *  reads the value back (matching happens in Postgres), so text in, text out. */
const tsvector = customType<{ data: string; driverData: string }>({ dataType: () => "tsvector" });

/**
 * Journal entities. The journal lives here (D4 folded OJS into Harbour); there
 * is no external OJS to sync to. Purchases of paywalled articles and issues
 * flow through `contributions` (type = article_purchase / issue_purchase).
 */

// DOI lifecycle, shared by issues and articles: assigned → submitted → registered
// (+ error / stale). Declared up here so journalIssues can reference it.
export const doiStatus = pgEnum("doi_status", ["assigned", "submitted", "registered", "error", "stale"]);

export const journalIssues = pgTable(
  "journal_issues",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Provenance for the OJS migration (e.g. "ojs:issue:409"); idempotent re-import. */
    sourceRef: text("source_ref"),
    volume: integer("volume"),
    number: integer("number"),
    title: text("title"),
    /** Issue editors, free text (e.g. "Jane Doe, John Smith") — shown on the issue page. */
    editors: text("editors"),
    slug: text("slug").notNull(),
    /** Cover image in object storage (e.g. journal/issues/<id>/cover.jpg); null = no cover. */
    coverImageKey: text("cover_image_key"),
    coverImageAlt: text("cover_image_alt"),
    /** Full-issue PDF in object storage; download is member-gated (it bundles paywalled articles). */
    pdfFileKey: text("pdf_file_key"),
    // No per-issue price column: a single-issue purchase is a flat global price
    // configured in Journal → Journal settings. Access is the only per-issue lever.
    // The issue's OWN Crossref DOI (distinct from its articles' DOIs) — Crossref
    // registers a journal_issue DOI alongside the article DOIs. Same lifecycle:
    // assigned → submitted → registered (+ error / stale).
    doi: text("doi"),
    doiStatus: doiStatus("doi_status"),
    doiBatchId: text("doi_batch_id"),
    doiError: text("doi_error"),
    doiSubmittedAt: timestamp("doi_submitted_at", { withTimezone: true }),
    doiRegisteredAt: timestamp("doi_registered_at", { withTimezone: true }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    /** When copy closes for this issue. NULL = not decided yet, which every back
     *  issue is and which is the honest default — the Society has never recorded
     *  this, so nothing can be inferred for one. Setting it is what creates the
     *  issue's calls for contributions (services/journal-calls.ts). */
    submissionsCloseAt: timestamp("submissions_close_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("journal_issues_slug_unique").on(t.slug),
    // A DOI is permanent once registered; the unique index (partial — doi is
    // nullable) is the real guard against a concurrent assign minting a duplicate.
    uniqueIndex("journal_issues_doi_unique").on(t.doi).where(sql`${t.doi} is not null`),
  ],
);

/**
 * Editorial sections within an issue (Editorial, Articles, Book Reviews…),
 * mirroring OJS sections. `position` is the running order inside an issue's TOC.
 */
export const journalSections = pgTable("journal_sections", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Provenance for the OJS migration (e.g. "ojs:section:46"); idempotent re-import. */
  sourceRef: text("source_ref"),
  title: text("title").notNull(),
  position: integer("position").notNull().default(0),
});

/**
 * Access rule per article: freely readable, or paywalled. Paywall ≠ members-only
 * content — it's *included* for members and pay-per-article (or join) for
 * non-members. So there are two levels, with membership granting included access.
 */
export const articleAccess = pgEnum("article_access", ["open", "paywall"]);
export const galleyFormat = pgEnum("galley_format", ["pdf", "jats", "html"]);

export const journalArticles = pgTable(
  "journal_articles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Provenance for the OJS migration (e.g. "ojs:sub:9832"); idempotent re-import.
     * Submission id, not publication id: the latter is reassigned on every reimport. */
    sourceRef: text("source_ref"),
    /** null for online-first articles not yet assigned to an issue. */
    issueId: uuid("issue_id").references(() => journalIssues.id, { onDelete: "set null" }),
    /** Editorial section (Editorial / Articles / Book Reviews…); null = unsectioned. */
    sectionId: uuid("section_id").references(() => journalSections.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    subtitle: text("subtitle"),
    abstract: text("abstract"),
    /** Rendered full-text galley (HTML). null when only a PDF galley exists. Gated by `access`. */
    bodyHtml: text("body_html"),
    /** SHA-256 of bodyHtml, maintained by Postgres (pgcrypto) so it can never
     *  drift from the body whatever code path edits it. Compared against
     *  archive_reviews.contentHash to invalidate stale approvals. */
    bodyHash: text("body_hash").generatedAlwaysAs(sql`encode(digest(body_html, 'sha256'), 'hex')`),
    slug: text("slug").notNull(),
    /** Crossref DOI, once assigned (idempotent — never recomputed once set). */
    doi: text("doi"),
    /** Honest DOI lifecycle (Crossref deposit is async): assigned → submitted →
     *  registered; plus error (deposit failed) and stale (registered but the
     *  resource URL changed and it needs re-depositing — e.g. after migration). */
    doiStatus: doiStatus("doi_status"),
    /** Crossref deposit batch id — correlates the async result. */
    doiBatchId: text("doi_batch_id"),
    /** Last Crossref error text, when doiStatus = error. */
    doiError: text("doi_error"),
    doiSubmittedAt: timestamp("doi_submitted_at", { withTimezone: true }),
    /** When Crossref confirmed registration (the DOI resolves from then). */
    doiRegisteredAt: timestamp("doi_registered_at", { withTimezone: true }),
    /** Per-article licence URL for the deposit (else the journal default). */
    license: text("license"),
    /** Reviewed work (book reviews) — structured "Review of:" metadata. An
     *  improvement on OJS (which buries this in the title); imports empty and is
     *  filled going forward. ISBN also feeds the Crossref isReviewOf relation. */
    reviewedWorkTitle: text("reviewed_work_title"),
    reviewedWorkAuthors: text("reviewed_work_authors"),
    reviewedWorkPublisher: text("reviewed_work_publisher"),
    reviewedWorkYear: integer("reviewed_work_year"),
    reviewedWorkIsbn: text("reviewed_work_isbn"),
    /**
     * First and last printed page, from each JATS galley's `<fpage>`/`<lpage>`
     * and set on import from the publishing pipeline; deposited to Crossref, which
     * asks for them; rendered in every citation format.
     *
     * Null means unknown, never zero. Integer because every real value is one;
     * Crossref permits alpha and roman-numeral pages, and a printed "xii" would
     * change this column.
     */
    firstPage: integer("first_page"),
    lastPage: integer("last_page"),
    /**
     * Keywords, in printed order, from the JATS galley's `<kwd-group>`: set on
     * import from the publishing pipeline and carried by the journal export.
     * Null means the JATS lists none; an empty array is never written
     * (`usableKeywords` in lib/jats.ts). Not searched and not shown.
     */
    keywords: text("keywords").array(),
    /**
     * Where the article sits in its issue's table of contents — the thing the
     * journal admin drags. Sorted after `journal_sections.position`, so a
     * section is still the outer grouping and this is the running order inside
     * it (numbered across the whole issue; see the migration).
     *
     * 🛑 NULL MEANS "NOT PLACED YET", NOT ZERO. Postgres sorts NULLs last on
     * ASC, so an article added to an issue after somebody has reordered it
     * lands at the end. `created_at` is the tie-break, so an issue nobody has
     * reordered reads in the order its articles were added.
     *
     * 🛑 NOT the DOI running order. `services/doi.ts` derives "ea.38.1.001"
     * from (first_page, source_ref, title) and those suffixes are minted and
     * permanent — dragging a TOC row must never re-mint one.
     */
    tocPosition: integer("toc_position"),
    access: articleAccess("access").notNull().default("paywall"),
    // No per-article price column: a paywalled single article is a flat global
    // price configured in Journal → Journal settings; members read included; open = free.
    // `access` (open | paywall) is the only per-article pricing lever.
    pdfPath: text("pdf_path"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * What the archive search actually matches against — the article itself,
     * weighted title+subtitle (A) → abstract (B) → reviewed work (C) → body (D).
     *
     * Generated always, like bodyHash and for the same reason: the text has four
     * write paths (import, rebuild, override, correction) and a column Postgres
     * maintains cannot be forgotten by a fifth.
     *
     * 🛑 ~12 KB a row, so do not fetch it in a bare `db.select()`. Nothing needs
     * to READ it — matching happens inside Postgres against the GIN index — and
     * `buildArchivePlan` drops it from its column list for exactly this reason.
     */
    searchTsv: tsvector("search_tsv").generatedAlwaysAs(
      sql`setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(subtitle, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(abstract, '')), 'B') ||
    setweight(to_tsvector('english',
      coalesce(reviewed_work_title, '') || ' ' ||
      coalesce(reviewed_work_authors, '')), 'C') ||
    setweight(to_tsvector('english',
      regexp_replace(coalesce(body_html, ''), '<[^>]*>', ' ', 'g')), 'D')`,
    ),
  },
  (t) => [
    uniqueIndex("journal_articles_slug_unique").on(t.slug),
    uniqueIndex("journal_articles_doi_unique").on(t.doi).where(sql`${t.doi} is not null`),
    index("journal_articles_issue_toc_idx").on(t.issueId, t.tocPosition),
    index("journal_articles_search_tsv_idx").using("gin", t.searchTsv),
  ],
);

/**
 * What an article WAS, before a rebuild from a corrected PDF replaced it.
 *
 * A rebuild regenerates the text, the JATS and the HTML together, so the three
 * cannot drift apart by hand, which makes it destructive. This is the way back.
 *
 * 🛑 `galleys` holds ARCHIVAL keys, not the live ones. A galley's key is fixed
 * per article (`journal/<articleId>/<format>.<ext>`, services/galleys.ts), so a
 * rebuild writing there would destroy the bytes this row exists to keep. The
 * rebuild copies the current file to
 * `journal/<articleId>/superseded/<revisionId>/<format>.<ext>` and records that
 * here; the live key never moves.
 */
export const articleRevisions = pgTable(
  "article_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    articleId: uuid("article_id")
      .notNull()
      .references(() => journalArticles.id, { onDelete: "cascade" }),
    title: text("title"),
    bodyHtml: text("body_html"),
    /** [{ format, storage_key, size_bytes, label }] — the archival copies. */
    galleys: jsonb("galleys").notNull().default([]),
    /** Typed by the office. The only human-written field, and the one that
     *  answers "why did this text change?" a year later. */
    reason: text("reason"),
    supersededByLabel: text("superseded_by_label"),
    supersededAt: timestamp("superseded_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("article_revisions_article_idx").on(t.articleId, t.supersededAt.desc())],
);

/**
 * Where a rendition's bytes came from (migration 0182).
 *
 * `generated` — the publishing pipeline or a rebuild wrote it from the PDF.
 * `uploaded` — the office put it here itself, overriding what would be derived.
 */
export const galleyProvenance = pgEnum("galley_provenance", ["generated", "uploaded"]);

// Article renditions for archiving and reading: PDF, JATS XML, HTML. The
// bytes live in object storage (R2) or a local volume; the row holds the key.
export const articleGalleys = pgTable("article_galleys", {
  id: uuid("id").primaryKey().defaultRandom(),
  articleId: uuid("article_id")
    .notNull()
    .references(() => journalArticles.id, { onDelete: "cascade" }),
  format: galleyFormat("format").notNull(),
  /** Storage object key (e.g. journal/<articleId>/pdf). */
  fileKey: text("file_key").notNull(),
  mime: text("mime").notNull(),
  label: text("label"),
  sizeBytes: integer("size_bytes"),
  position: integer("position").notNull().default(0),
  /**
   * 🛑 THE ONE FACT THAT KEEPS AN OVERRIDE FROM BEING SILENTLY DESTROYED. A
   * rebuild regenerates every rendition from the PDF; without this column it
   * cannot tell a hand-corrected full text from the one it wrote itself.
   */
  provenance: galleyProvenance("provenance").notNull().default("generated"),
  /** When the current bytes arrived by that route. Null where it predates the column. */
  provenanceAt: timestamp("provenance_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("article_galleys_article_idx").on(t.articleId)]);

export const journalAuthors = pgTable("journal_authors", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Dedup/provenance key for migrated authors (normalised name), e.g. "ojs:author:edda-van-doorne". */
  sourceRef: text("source_ref"),
  /** Linked where the author is a member; null for external authors. */
  memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  affiliation: text("affiliation"),
  orcid: text("orcid"),
  /** Drives `authenticated="true"` on the Crossref <ORCID> element. Nothing
   *  sets it: the author sign-back that did is removed (docs/removed-features.md),
   *  and it and the three columns below are kept so it can return. */
  orcidAuthenticated: boolean("orcid_authenticated").notNull().default(false),
  orcidVerifyToken: text("orcid_verify_token"),
  orcidVerifiedAt: timestamp("orcid_verified_at", { withTimezone: true }),
  orcidVerifyExpiresAt: timestamp("orcid_verify_expires_at", { withTimezone: true }),
}, (t) => [
  // Mirrors the partial unique index created in SQL by migration 0120.
  uniqueIndex("journal_authors_orcid_verify_token_key").on(t.orcidVerifyToken).where(sql`${t.orcidVerifyToken} is not null`),
]);

/**
 * Author identity keys with no row of their own: the key a rename left behind,
 * and the merged-away author's key after a merge. The importer resolves a
 * byline it cannot find in `journal_authors.source_ref` through here, so a
 * rename or a merge does not come back as a duplicate at the next import
 * (docs/journal-content-corrections.md, "Author name changes").
 *
 * A key names one author or it names nothing, hence the primary key. The live
 * row always wins: `journal_authors.source_ref` is read first.
 */
export const journalAuthorAliases = pgTable(
  "journal_author_aliases",
  {
    sourceRef: text("source_ref").primaryKey(),
    authorId: uuid("author_id")
      .notNull()
      .references(() => journalAuthors.id, { onDelete: "cascade" }),
    /** The name the key was slugged from. */
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("journal_author_aliases_author_idx").on(t.authorId)],
);

/**
 * Issue editors, derived from the free-text `journal_issues.editors` on save and
 * linked to member records by name (like article authors). One row per editor
 * per issue, in order. `memberId` null = external editor / no member match. The
 * text column stays the editable source; this table is the linked, queryable
 * projection (member "issues edited", editor→profile links).
 */
export const journalIssueEditors = pgTable(
  "journal_issue_editors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => journalIssues.id, { onDelete: "cascade" }),
    memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    position: integer("position").notNull().default(0),
  },
  (t) => [index("journal_issue_editors_issue_idx").on(t.issueId), index("journal_issue_editors_member_idx").on(t.memberId)],
);

export const articleAuthors = pgTable(
  "article_authors",
  {
    articleId: uuid("article_id")
      .notNull()
      .references(() => journalArticles.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => journalAuthors.id, { onDelete: "cascade" }),
    /** Author order on the byline. */
    position: integer("position").notNull(),
    /** The name this byline was printed under, when it differs from the
     *  author's current name. Null: the byline shows `journal_authors.name`. */
    printedName: text("printed_name"),
  },
  (t) => [primaryKey({ columns: [t.articleId, t.authorId] }), index("article_authors_author_idx").on(t.authorId)],
);

/**
 * Precomputed "related articles" (top-5 per article), ported from the OJS
 * smarter-similar-articles cache (offline hybrid TF-IDF + embedding scoring;
 * see pharkie-ojs-plugins). Render is a PK lookup. Recompute-for-new-articles
 * is backlogged with the pipe4b TS port.
 */
export const relatedArticles = pgTable(
  "related_articles",
  {
    articleId: uuid("article_id")
      .notNull()
      .references(() => journalArticles.id, { onDelete: "cascade" }),
    relatedId: uuid("related_id")
      .notNull()
      .references(() => journalArticles.id, { onDelete: "cascade" }),
    /** 1-based rank within the article's list. */
    position: integer("position").notNull(),
    /** Blended similarity score (0–1) from the offline build. */
    score: real("score"),
  },
  (t) => [primaryKey({ columns: [t.articleId, t.relatedId] })],
);

/**
 * Archive Checker review decisions (port of the OJS archive-checker plugin):
 * approved — content matches the original PDF; needs_fix — a problem was
 * reported (with a comment); recheck — pipeline re-run, ready for re-review
 * (counts as unchecked again); deferred — parked pending a decision (counts
 * as a problem). An article's effective status is its *latest* review.
 */
export const archiveReviewDecision = pgEnum("archive_review_decision", ["approved", "needs_fix", "recheck", "deferred"]);

/**
 * Archive Checker reviews — full history per article (audit trail), ported
 * from the OJS plugin's `archive_checker_reviews` and appended to by the
 * Harbour checker UI. Members compare each archive article's original PDF
 * against the converted HTML and approve or report problems.
 */
export const archiveReviews = pgTable(
  "archive_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Provenance for the OJS migration (e.g. "ojs:acr:123"); idempotent re-import. */
    sourceRef: text("source_ref"),
    articleId: uuid("article_id")
      .notNull()
      .references(() => journalArticles.id, { onDelete: "cascade" }),
    /** The reviewer where matched to a member; null for unmatched OJS-era reviewers. */
    reviewerId: uuid("reviewer_id").references(() => members.id, { onDelete: "set null" }),
    /** Display-name snapshot at review time (OJS username on import) — survives member deletion. */
    reviewerName: text("reviewer_name").notNull(),
    decision: archiveReviewDecision("decision").notNull(),
    /** Why it needs fixing (null for approvals). */
    comment: text("comment"),
    /** SHA-256 of the article's bodyHtml at review time; a later change to the
     *  body makes the latest approval stale (re-review needed). */
    contentHash: text("content_hash"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("archive_reviews_article_created_idx").on(t.articleId, t.createdAt),
    uniqueIndex("archive_reviews_source_ref_unique").on(t.sourceRef),
  ],
);

export const citations = pgTable("citations", {
  id: uuid("id").primaryKey().defaultRandom(),
  articleId: uuid("article_id")
    .notNull()
    .references(() => journalArticles.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  rawText: text("raw_text").notNull(),
  /** DOI of the cited work, where resolvable. */
  doi: text("doi"),
  // Structured fields (docs/journal-references.md §1). All nullable: null kind
  // means not classified, and a reference without them renders as raw_text.
  /** One of CITATION_KINDS (src/lib/journal-references.ts), checked in the service. */
  kind: text("kind"),
  /** 0 to 1, for the reference as a whole. */
  confidence: real("confidence"),
  /** The parser placed its titles well enough to render markup. */
  placed: boolean("placed"),
  /** `parser`, `crossref` or `person`: who last set the fields. */
  source: text("source"),
  /** The parser build that wrote it, so a re-run replaces only its own work. */
  parserVersion: text("parser_version"),
  parsedAt: timestamp("parsed_at", { withTimezone: true }),
}, (t) => [index("citations_article_idx").on(t.articleId)]);

// One row per field value of a reference. Every field is a span of raw_text
// (half-open, Unicode code points); `value` equals the slice at the span, which
// services/journal-citation-fields.ts checks on every write.
export const citationFields = pgTable(
  "citation_fields",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    citationId: uuid("citation_id")
      .notNull()
      .references(() => citations.id, { onDelete: "cascade" }),
    /** One of CITATION_FIELDS (src/lib/journal-references.ts). */
    field: text("field").notNull(),
    /** Order within a repeated field (the third author is 2); 0 otherwise. */
    ordinal: smallint("ordinal").notNull().default(0),
    spanStart: integer("span_start").notNull(),
    spanEnd: integer("span_end").notNull(),
    /** `value` as the reference list shows it: only capitals may differ. Null shows `value`. */
    styled: text("styled"),
    value: text("value").notNull(),
    source: text("source").notNull(),
    confidence: real("confidence"),
  },
  (t) => [uniqueIndex("citation_fields_citation_field_ordinal_unique").on(t.citationId, t.field, t.ordinal)],
);

// Journal content statistics (docs/journal-stats.md): aggregate daily usage
// counters, bot-filtered and staff-excluded at capture. Deliberately no per-visit
// rows, no PII, no per-member reading history — a qualifying event is a single
// UPSERT increment. page_views = article page opened; fulltext_views = the full
// text was served (inline HTML for entitled/open readers, or a download);
// downloads = galley download only (a sub-detail of fulltext_views). All rollups
// (issue/section/author/access) are joins onto journalArticles.
export const articleUsageDaily = pgTable(
  "article_usage_daily",
  {
    articleId: uuid("article_id")
      .notNull()
      .references(() => journalArticles.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    pageViews: integer("page_views").notNull().default(0),
    fulltextViews: integer("fulltext_views").notNull().default(0),
    downloads: integer("downloads").notNull().default(0),
    /** Imported from Umami for the OJS-era days (scripts/ops/journal-umami-backfill.ts):
     *  SET by the import, never incremented, so a re-run cannot double count.
     *  An imported download counts as a full-text view too. */
    importedPageViews: integer("imported_page_views").notNull().default(0),
    importedDownloads: integer("imported_downloads").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.articleId, t.day] }), index("article_usage_daily_day_idx").on(t.day)],
);

/**
 * Built copies of the journal's FILE archive (~626 MB), and when each expires.
 *
 * The catalogue export is a button; the files are too big for one, so a
 * background job builds them onto the uploads volume and this row is the state
 * of that build. Migration 0128 carries the full reasoning.
 *
 * 🛑 `expiresAt` is set when the build is REQUESTED, not when it finishes, so a
 * build that never completes still expires. The nightly sweep deletes the file
 * and marks the row — without it, every press of the button would leave another
 * whole copy of the journal on the same disk as the journal.
 */
export const journalArchiveBuilds = pgTable(
  "journal_archive_builds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** SET NULL, not CASCADE: deleting a member must not delete the record that
     *  an archive was taken. The label below survives them. */
    requestedBy: uuid("requested_by").references(() => members.id, { onDelete: "set null" }),
    requestedByLabel: text("requested_by_label").notNull(),
    /** queued → building → ready → (expired | failed). */
    status: text("status").notNull().default("queued"),
    fileKey: text("file_key"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    fileCount: integer("file_count"),
    /** Files the plan named that had no bytes in storage. Counted, never hidden:
     *  an archive missing galleys is not an archive. */
    missingCount: integer("missing_count").notNull().default(0),
    error: text("error"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    readyAt: timestamp("ready_at", { withTimezone: true }),
  },
  (t) => [
    index("journal_archive_builds_status_expiry_idx").on(t.status, t.expiresAt),
    index("journal_archive_builds_created_idx").on(t.createdAt),
  ],
);

/** Full-issue PDF served = a full-text view of the issue bundle (distinct artefact
 *  from its articles). */
export const issueUsageDaily = pgTable(
  "issue_usage_daily",
  {
    issueId: uuid("issue_id")
      .notNull()
      .references(() => journalIssues.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    fulltextViews: integer("fulltext_views").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.issueId, t.day] })],
);

/**
 * Publishing a journal issue from the browser — the state of one build.
 *
 * The work runs in a separate container over HTTP (`scripts/pipeline/server.py`)
 * in a directory on a shared volume. 🛑 THIS ROW IS THE STATE OF RECORD: the
 * service keeps only enough to survive its own restart, so the screen reads
 * this and a build does not depend on that container still being up. Design:
 * docs/journal-pipeline-server.md. Shaped like `journalArchiveBuilds`, the same
 * shape of problem.
 */
export const journalIssueBuilds = pgTable(
  "journal_issue_builds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** SET NULL, not CASCADE: deleting a member must not delete the record that
     *  an issue was published, nor the label saying by whom. */
    requestedBy: uuid("requested_by").references(() => members.id, { onDelete: "set null" }),
    requestedByLabel: text("requested_by_label").notNull(),
    /** The WIZARD's state: uploaded → deriving → awaiting_review → building →
     *  awaiting_publish → published | failed. */
    status: text("status").notNull().default("uploaded"),
    /** The PIPELINE's last stage: derive, validate, split, extract, jats,
     *  crossref, galleys. Distinct from `status` on purpose — one says where
     *  the office is, the other what the pipeline last did. */
    stage: text("stage"),
    sourceFilename: text("source_filename"),
    /** '37.2'. Null until derive has read the cover — the volume is not known
     *  at upload time, which is why derive_toc.py has --into-corpus. */
    volume: text("volume"),
    /** The build's directory under the work volume. */
    workKey: text("work_key"),
    /** Set when this build is rebuilding ONE article from a corrected PDF;
     *  NULL for a whole-issue build. Same four stages over a one-entry toc.json,
     *  and the same one-at-a-time rule, because the pipeline container has a
     *  global run lock whatever kind of job it is running. */
    articleId: uuid("article_id").references(() => journalArticles.id, { onDelete: "cascade" }),
    /** True when the article was created FROM this PDF and its title is a
     *  placeholder waiting to be replaced by the one read out of the file.
     *  Suppresses the extracted-title check, which would otherwise refuse every
     *  correct PDF-first upload for disagreeing with a placeholder. */
    articleTitleProvisional: boolean("article_title_provisional").notNull().default(false),
    /** 🛑 A SNAPSHOT, not the working copy. The file in the build directory is
     *  what the stages read; this is the record of what was published, kept so
     *  it survives the directory being swept. Never read it back into the
     *  pipeline. */
    tocJson: jsonb("toc_json"),
    /** Every stage's output, verbatim. Not a summary — see the migration. */
    log: text("log"),
    error: text("error"),
    publishedIssueId: uuid("published_issue_id").references(() => journalIssues.id, { onDelete: "set null" }),
    /** Set when the build STARTS, so an abandoned one still expires. The row
     *  outlives the sweep; it is the record that an issue was published. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
  },
  (t) => [
    index("journal_issue_builds_status_expiry_idx").on(t.status, t.expiresAt),
    index("journal_issue_builds_created_idx").on(t.createdAt),
  ],
);

/**
 * One call for contributions against one issue.
 *
 * 🛑 MODELLED ON `event_reminders`, DELIBERATELY AND CLOSELY. An issue's
 * submissions deadline is to its calls what an event's start time is to its
 * reminders: the anchor, owned by the thing itself rather than by a calendar in
 * settings. Audience source + label, an offset, a derived send time, a sent
 * stamp and a recipient count all mean exactly what they mean there, and
 * should keep meaning it.
 *
 * One field differs, on purpose:
 *
 *  · `campaignId` — a call IS a scheduled campaign, because the composer, the
 *    send ring and a cancellable schedule live on the campaign path. This row
 *    is the issue's record of it; rescheduling and cancelling act on the
 *    campaign's own schedule rather than a second one that could disagree.
 *
 * An unwanted call is DELETED, as an unwanted event reminder is; the audit
 * trail records who removed it. There are no "cancelled" rows.
 */
export const journalIssueCalls = pgTable(
  "journal_issue_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => journalIssues.id, { onDelete: "cascade" }),
    /** WHICH EMAIL this call sends — a template id from src/lib/journal-calls.ts.
     *  Per call rather than per position: an issue may carry six, and two of
     *  them may send the same email. Text rather than an enum, like
     *  `event_reminders.kind`. */
    kind: text("kind").notNull().default("call"),
    /** Audience source — a saved view. */
    audienceViewId: uuid("audience_view_id"),
    /** Human label for the audience, resolved at create time for display. */
    audienceLabel: text("audience_label").notNull().default(""),
    /** Days before `submissionsCloseAt` (one of CALL_OFFSETS) — how `sendAt` was
     *  ARRIVED AT, not what an editor sets. Once `dateSetByHand` is true this is
     *  history and nothing reads it. */
    offsetDays: integer("offset_days").notNull(),
    /** When it sends. Derived from the deadline and the offset, and moved with
     *  the deadline — unless `dateSetByHand`. */
    sendAt: timestamp("send_at", { withTimezone: true }).notNull(),
    /** 🛑 The editor named the day, so stop computing it. A hand-set date
     *  survives a later change to the issue's deadline; a computed one moves
     *  with it. Only the DAY is pinned — the clock is still the Society's one
     *  send-time setting. */
    dateSetByHand: boolean("date_set_by_hand").notNull().default(false),
    /** The scheduled campaign this call sends as. SET NULL rather than CASCADE:
     *  if somebody deletes the campaign, the issue should still show that a call
     *  was meant to go and no longer will. */
    campaignId: uuid("campaign_id").references(() => emailCampaigns.id, { onDelete: "set null" }),
    /** Whose name it goes out under — the member who set the deadline, told to
     *  them at the moment they set it. Their `journal:write` is re-checked when
     *  it fires, so an editor who has left the journal cannot send. */
    scheduledBy: uuid("scheduled_by").references(() => members.id, { onDelete: "set null" }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    recipientCount: integer("recipient_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("journal_issue_calls_issue_idx").on(t.issueId),
    index("journal_issue_calls_due_idx").on(t.sendAt).where(sql`${t.sentAt} is null`),
  ],
);
