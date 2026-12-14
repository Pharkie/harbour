import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import type { SitePageContent } from "../../lib/site-blocks.js";
import type { AppSectionKey } from "../../lib/site-sections.js";
import { members } from "./members.js";

// The page-content type lives in lib/site-blocks.ts, not here: the admin
// bundle needs it and cannot import a module that pulls in Drizzle.

/**
 * Postgres `tsvector`. drizzle has no built-in for it, and the value is never
 * read back — matching happens inside Postgres against the GIN index — so text
 * in, text out. Declared here rather than imported from the journal schema
 * because a schema file should not depend on an unrelated one for a primitive.
 */
const tsvector = customType<{ data: string; driverData: string }>({ dataType: () => "tsvector" });

/**
 * The Website section: content pages the Society edits itself, plus the file
 * library they draw on. `docs/website-editing.md` carries the
 * boundary this implements, and the rule it enforces: if a page is listed in
 * Website → Pages, the Society can change it; if it isn't, it's a developer job.
 */

export const sitePages = pgTable(
  "site_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Public path without a leading slash: "constitution",
     *  "about/publications/journal". */
    slug: text("slug").notNull(),
    /** What the editor is working on. Always present. */
    draft: jsonb("draft").$type<SitePageContent>().notNull(),
    /** What the public site serves. NULL = never published (404). */
    published: jsonb("published").$type<SitePageContent>(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedBy: uuid("published_by").references(() => members.id, { onDelete: "set null" }),
    /**
     * Which page took this one off the site, when unpublishing a section page
     * carried its pages with it.
     *
     * 🛑 IT IS WHAT MAKES THE ACT REVERSIBLE WITHOUT BEING GREEDY. Publishing
     * the section again publishes exactly the pages this names, so a page the
     * office had already unpublished on its own stays unpublished: it was not
     * taken off by that act, so it is not put back by its undo. Cleared the
     * moment the page is published by any route, because it is then on the site
     * on its own terms.
     */
    unpublishedWithPageId: uuid("unpublished_with_page_id").references((): AnyPgColumn => sitePages.id, { onDelete: "set null" }),
    /**
     * Which code section took this page off the site: a key from
     * `APP_SECTION_KEYS`. The same job as `unpublishedWithPageId`, for a section
     * that is code rather than a page, so it holds a key and not an id.
     * Publishing the section again publishes exactly the pages naming it, and
     * any publish of the page on its own clears it.
     */
    unpublishedWithSection: text("unpublished_with_section").$type<AppSectionKey>(),
    /**
     * The words the site was serving when this page came off it, by any
     * route: its own Unpublish, the section page above it, or a code section
     * it is filed under. Publish puts back exactly these, so an edit saved and
     * never published stays a draft. NULL while the page is on the site, and on
     * one that never was.
     *
     * 🛑 A MIGRATION THAT REWRITES `published` SHOULD REWRITE THIS TOO, or a
     * page that is off when it runs comes back with the words from before it.
     * 🛑 AND IT INSERTS A `site_page_versions` ROW HOLDING THE NEW `published`
     * (label 'System'), or Version history, which marks the newest row equal
     * to `published`, marks none as live.
     */
    lastPublished: jsonb("last_published").$type<SitePageContent>(),
    /** Set on a page a role works in as its home (lib/role-homes.ts): 'circular'
     *  is the one the Circular editor edits and publishes. Looked up by this,
     *  never by address. Null for every other page. */
    systemKey: text("system_key"),
    /** The WordPress post this page was imported from (scripts/migrate/import-wp-news.ts),
     *  the key a re-run finds it by. Null for every page made in Harbour. */
    wpPostId: integer("wp_post_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid("updated_by").references(() => members.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Site search over what the public site serves (`published` only; heading
     *  and title weigh most, then description, then the body). The expression
     *  still names `lead`, which no page carries since
     *  20261130T080645_page_heading_then_content.sql; dropping it means
     *  re-creating a generated column, a contract step for a later release. Null
     *  tsvector for a page never published. Generated, never written. */
    searchTsv: tsvector("search_tsv").generatedAlwaysAs(
      sql`setweight(to_tsvector('english', coalesce("published"->>'heading', '') || ' ' || coalesce("published"->>'title', '')), 'A') ||
  setweight(to_tsvector('english', coalesce("published"->>'lead', '') || ' ' || coalesce("published"->>'description', '')), 'B') ||
  setweight(to_tsvector('english', coalesce("published"->>'body', '')), 'C')`,
    ),
  },
  (t) => [
    uniqueIndex("site_pages_slug_idx").on(t.slug),
    uniqueIndex("site_pages_wp_post_id_idx").on(t.wpPostId).where(sql`${t.wpPostId} IS NOT NULL`),
    uniqueIndex("site_pages_system_key_idx").on(t.systemKey).where(sql`${t.systemKey} IS NOT NULL`),
    index("site_pages_search_tsv_idx").using("gin", t.searchTsv),
    index("site_pages_unpublished_with_idx").on(t.unpublishedWithPageId).where(sql`unpublished_with_page_id is not null`),
    index("site_pages_unpublished_with_section_idx").on(t.unpublishedWithSection).where(sql`unpublished_with_section is not null`),
  ],
);

/**
 * Folders the Society creates, renames and reorders, so a new kind of document is
 * an admin decision rather than a code change.
 */
export const siteFolders = pgTable(
  "site_folders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** Null is a root folder. The service refuses cycles; the FK's SET NULL
     *  only backstops a raw SQL delete by lifting orphans to the root. */
    parentId: uuid("parent_id"),
    /** Position among its SIBLINGS and in a folder picker; ties break on name. */
    sortOrder: integer("sort_order").notNull().default(0),
    /** Only a signed-in member may open what is in here. The LISTING stays
     *  public — titles and dates are findable, the bytes are not. Inherits
     *  downward, resolved in the service: see `membersOnlyFolderIds`. */
    membersOnly: boolean("members_only").notNull().default(false),
    /** Set on a folder the system relies on ('journal', 'newsletter-archive',
     *  'newsletter-covers'): the Journal folder is looked up by this (the Circular's two by their pinned ids), and nobody renames,
     *  moves or deletes it. Null for every folder the Society made. */
    systemKey: text("system_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("site_folders_parent_idx").on(t.parentId, t.sortOrder),
    uniqueIndex("site_folders_system_key_idx").on(t.systemKey).where(sql`${t.systemKey} IS NOT NULL`),
    foreignKey({ columns: [t.parentId], foreignColumns: [t.id] }).onDelete("set null"),
  ],
);

/**
 * ONE library. An image is a kind of file — Finder has no images tab — so
 * pictures live here with everything else and get extra handling (a thumbnail,
 * dimensions, alt text) rather than a separate cupboard.
 *
 * It superseded `site_images` and `site_documents`, whose ids were carried
 * across unchanged: page bodies reference a picture by uuid.
 */
export const siteFiles = pgTable(
  "site_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Null is UNFILED, not deleted — removing a folder does not take its
     *  contents with it, which is what makes deleting one safe. */
    folderId: uuid("folder_id").references(() => siteFolders.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    storageKey: text("storage_key").notNull(),
    /** The file's CURRENT name, derived from `title` — what a reader's browser
     *  saves it as, and what is on the disk. */
    filename: text("filename").notNull(),
    /** What the uploader's computer called it. A record, not the truth. */
    originalFilename: text("original_filename"),
    /** Also the type discriminator: `image/*` is a picture. */
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    /** SHA-256 of the STORED bytes, so the same picture uploaded twice is one
     *  picture and the filename is not evidence either way. */
    contentHash: text("content_hash"),
    /** Pictures only. On the file rather than the page, so re-use cannot ship
     *  an undescribed image. */
    alt: text("alt"),
    width: integer("width"),
    height: integer("height"),
    /** Financial year for accounts, so a folder can list newest first. */
    year: integer("year"),
    /** This file's COVER — another picture in this same library, or null.
     *
     *  A cover is an ordinary picture that has been pointed at, not a new kind
     *  of object: that is what lets the Society replace one through the route they
     *  already know, uploading a picture in Website → Files and choosing it.
     *  Self-referential because there is one library, the same way
     *  `site_folders.parent_id` points into its own table.
     *
     *  🛑 SET NULL, never cascade — deleting a cover picture must not take the
     *  document with it. Null is the normal state: most files here are policies
     *  and forms that will never have one, so a listing's no-cover path is the
     *  main path rather than an edge case. */
    coverFileId: uuid("cover_file_id"),
    sortOrder: integer("sort_order").notNull().default(0),
    uploadedBy: uuid("uploaded_by").references(() => members.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("site_files_folder_idx").on(t.folderId, t.sortOrder),
    index("site_files_hash_idx").on(t.contentHash),
    index("site_files_type_idx").on(t.contentType),
    foreignKey({ columns: [t.coverFileId], foreignColumns: [t.id] }).onDelete("set null"),
  ],
);

/**
 * THE FILES SCREEN'S BIN (services/site-file-bin.ts). A deleted file's
 * `site_files` row, as it was, kept 30 days so it can be put back with the
 * same id: every link to it works again. Its stored object stays at its key
 * until the bin is emptied.
 *
 * 🛑 A SEPARATE TABLE, NOT A FLAG ON `site_files`: nothing that reads the
 * library (the serving route, a page's pictures, the members-only check, the
 * export) has to remember to leave binned files out, so none can serve one.
 */
export const siteFilesBin = pgTable(
  "site_files_bin",
  {
    /** The file's own id, kept for the restore. */
    id: uuid("id").primaryKey(),
    /** The `site_files` row as it was, dates as ISO strings. */
    row: jsonb("row").$type<Record<string, unknown>>().notNull(),
    title: text("title").notNull(),
    /** The folder it was in, by name, for the bin's list: the folder may go. */
    folderName: text("folder_name"),
    storageKey: text("storage_key").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull().defaultNow(),
    deletedBy: uuid("deleted_by").references(() => members.id, { onDelete: "set null" }),
    /** Members only when it was deleted: a restore never opens it to everyone. */
    membersOnly: boolean("members_only").notNull().default(false),
    /** For the bytes a replace took off a file: the file they are an earlier
     *  version of. Null for a deleted file. No reference: the file may be binned too. */
    fileId: uuid("file_id"),
  },
  (t) => [index("site_files_bin_deleted_at_idx").on(t.deletedAt)],
);

/**
 * The site's WHOLE navigation, as one tree: the top menu, both section rails
 * and the footer. `docs/site-navigation.md` is its design; `src/lib/site-nav.ts`
 * holds the seed, the fallback and the caps.
 *
 * 🛑 THE CHECK CONSTRAINTS ARE IN THE MIGRATION, because Drizzle cannot express
 * them: exactly one of `pageId` / `target` / neither, decided by `kind`, and
 * `root` limited to the two roots. So are the uniques' `nulls not distinct`,
 * which Drizzle's index builder has no word for, and which is the half that
 * makes them apply to a first-level entry at all, since its `parentId` is null.
 */
export const siteNavEntries = pgTable(
  "site_nav_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** `menu` — the header, whose first level IS the top menu and whose entries
     *  with children have a section rail. `footer` — the footer's one list of
     *  links, all at its first level. */
    root: text("root").$type<"menu" | "footer">().notNull(),
    /** Null is a first-level entry of its root. */
    parentId: uuid("parent_id").references((): AnyPgColumn => siteNavEntries.id, { onDelete: "cascade" }),
    /** 0-based, within one parent. Rewritten whole on every reorder. */
    position: integer("position").notNull(),
    /** `page` (by id, so it follows a change of address) · `route` (a code
     *  route's address) · `heading` (a word with no target — a footer column). */
    kind: text("kind").$type<"page" | "route" | "heading">().notNull(),
    pageId: uuid("page_id").references(() => sitePages.id, { onDelete: "restrict" }),
    /** A code route's address, without a leading slash. */
    target: text("target"),
    /** The short name shown instead of what the target is called. Required on a
     *  heading. */
    label: text("label"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("site_nav_entries_parent_idx").on(t.root, t.parentId, t.position),
    // Once per PARENT, not once per site: /journal is a top-level section AND a
    // cross-link under About → Publications.
    uniqueIndex("site_nav_entries_page_idx").on(t.root, t.parentId, t.pageId).where(sql`page_id is not null`),
    uniqueIndex("site_nav_entries_target_idx").on(t.root, t.parentId, t.target).where(sql`kind = 'route'`),
  ],
);

/**
 * One row per PUBLISH of a page. Draft saves are not versioned: a save is a
 * keystroke, a publish is a decision, and it is decisions people want back.
 */
export const sitePageVersions = pgTable(
  "site_page_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pageId: uuid("page_id")
      .notNull()
      .references(() => sitePages.id, { onDelete: "cascade" }),
    content: jsonb("content").$type<SitePageContent>().notNull(),
    publishedBy: uuid("published_by").references(() => members.id, { onDelete: "set null" }),
    /** Denormalised so the entry survives the person, like audit_log.actor_label. */
    publishedByLabel: text("published_by_label"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("site_page_versions_page_idx").on(t.pageId, t.createdAt)],
);

/**
 * An address a page used to live at. Written automatically when a page moves,
 * so an inbound link, a bookmark or a search result survives the move — nobody
 * has to know that a redirect is a thing.
 */
export const sitePageRedirects = pgTable(
  "site_page_redirects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The old address, without a leading slash. */
    fromSlug: text("from_slug").notNull(),
    pageId: uuid("page_id")
      .notNull()
      .references(() => sitePages.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("site_page_redirects_from_idx").on(t.fromSlug)],
);

/**
 * One PAGE of an extracted newsletter back issue.
 *
 * The archive search reads the journal articles (see
 * `journalArticles.searchTsv`) and the 26 issues of the members' magazine. An
 * issue is a whole PDF of many unrelated pieces with no per-piece titles or
 * authors, so it is a different KIND of result with its own model.
 *
 * 🛑 A PAGE, NOT AN ISSUE, and `ts_headline` is why. Quoting the matched words
 * back re-tokenises the whole document it is handed: an issue is ~150 KB, and
 * per-issue rows cost 128–142 ms for one page of five results, where a ~4 KB
 * page costs about a millisecond. The page number pays twice more: the result
 * can say which page matched, and link to it with a `#page=N` fragment.
 *
 * 🛑 DERIVED, AND RE-DERIVABLE. Nothing here is authored. Every row is machine
 * output from the archive indexing script reading the PDF in
 * the Files library, and dropping the lot costs one re-run.
 *
 * 🛑 THERE IS NO TITLE HERE, deliberately. The issue's name is read live from
 * `siteFiles.title`, which the Society can change in Website → Files; a copy here
 * would be stale from the next rename.
 */
export const hcIssuePage = pgTable(
  "hc_issue_page",
  {
    /** 🛑 CASCADE, where `siteFiles.coverFileId` is SET NULL. A cover is an
     *  independent picture a document merely points at; this text has no meaning
     *  without the PDF it was read out of, so deleting the issue must take its
     *  index with it rather than leave the search offering a row that 404s. */
    siteFileId: uuid("site_file_id")
      .notNull()
      .references(() => siteFiles.id, { onDelete: "cascade" }),
    /** 1-based, as a reader counts and as `#page=N` means it. */
    pageNumber: integer("page_number").notNull(),
    /**
     * The page as extracted.
     *
     * 🛑 MAY BE EMPTY, AND EMPTY PAGES ARE STORED. A full-page advertisement or
     * photograph extracts to nothing, and skipping it would make `count(*)` a
     * count of pages that happen to carry words rather than the issue's page
     * count — so a 32-page magazine would report 31, differently per issue, for
     * no reason a reader could guess.
     */
    text: text("text").notNull(),
    /** When the PDF was last read. Per row rather than per issue because the
     *  indexer rewrites an issue's pages together, so they share it, and an
     *  issue table would exist only to hold this one column. */
    extractedAt: timestamp("extracted_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * ONE WEIGHT, unlike the articles' A/B/C/D. An article has a title, a
     * subtitle, an abstract and a body to rank between; a magazine page is a
     * magazine page, so weighting would be inventing a signal. Ranking still
     * works — pages by `ts_rank_cd`, an issue by the sum of its pages'.
     */
    searchTsv: tsvector("search_tsv").generatedAlwaysAs(sql`to_tsvector('english', text)`),
  },
  (t) => [
    primaryKey({ columns: [t.siteFileId, t.pageNumber] }),
    index("hc_issue_page_search_tsv_idx").using("gin", t.searchTsv),
  ],
);
