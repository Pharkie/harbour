import { index, integer, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

import type { LinkKind } from "../../lib/link-extract.js";
import type { LinkBlockReason, LinkMark, LinkOutcome, LinkSource } from "../../lib/link-check.js";
import { members } from "./members.js";

/**
 * The broken-link report's two tables (docs/reports.md, "Broken links").
 *
 * Their own file rather than a corner of `website.ts`, because the report scans
 * six sections' content and belongs to none of them: pages, journal articles,
 * events, venues, recordings, system emails, campaign templates and the
 * navigation tree all land in the same two tables.
 *
 * The reasoning behind the shape — why the address and its appearances are
 * separate, and why a mark records the outcome it was made against — is in
 * migration `20260905T140930_content_link_checks.sql`, at length. The short
 * version: a link's outcome belongs to the ADDRESS and its position belongs to
 * the CONTENT, and only one of those changes when somebody edits a paragraph.
 */

/** One address, checked once however many places link to it. */
export const contentLinks = pgTable(
  "content_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** How it points, and therefore how it is checked. Only `external` is fetched. */
    kind: text("kind").$type<LinkKind>().notNull(),
    /** The canonical target: a normalised URL, `page:<uuid>`, or a normalised path. */
    url: text("url").notNull(),
    outcome: text("outcome").$type<LinkOutcome>().notNull().default("unchecked"),
    statusCode: integer("status_code"),
    /** Where a redirect landed. Set only when `outcome` is `redirected`. */
    redirectTarget: text("redirect_target"),
    /** 🛑 Why we declined to ask at all — see `blockedTarget` in
     *  lib/link-check.ts. `outcome` is `unreachable`; this is the word beside
     *  it. NULL whenever a request was actually made. */
    blockReason: text("block_reason").$type<LinkBlockReason>(),
    /** NULL until the fetcher has been round — the scan and the check are two passes. */
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    /** When it first stopped being `ok`; cleared on recovery. */
    brokenSince: timestamp("broken_since", { withTimezone: true }),
    /** The office's verdict: `unreachable` | `bot_protected` | `ignore`. */
    mark: text("mark").$type<LinkMark>(),
    /** 🛑 The outcome the mark was made against. The row comes back when the
     *  answer changes — see `markStillApplies` in lib/link-check.ts. */
    markOutcome: text("mark_outcome").$type<LinkOutcome>(),
    markedBy: uuid("marked_by").references(() => members.id, { onDelete: "set null" }),
    markedAt: timestamp("marked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("content_links_url_key").on(t.url), index("content_links_outcome_idx").on(t.outcome), index("content_links_stale_idx").on(t.lastCheckedAt)],
);

/**
 * Where one address appears. Rebuilt by every scan: rows not touched by the
 * latest one are deleted, so a link removed from a page stops being reported
 * without anything having to notice the edit.
 */
export const contentLinkOccurrences = pgTable(
  "content_link_occurrences",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    linkId: uuid("link_id")
      .notNull()
      .references(() => contentLinks.id, { onDelete: "cascade" }),
    /** `page` | `article` | `event` | `venue` | `recording` | `system_email` |
     *  `campaign_template` | `nav` | `member`. */
    source: text("source").$type<LinkSource>().notNull(),
    /** TEXT, not uuid: a system email is keyed by its template name. */
    sourceId: text("source_id").notNull(),
    /** Denormalised so the report is one query rather than six joins. */
    sourceLabel: text("source_label").notNull(),
    /** The admin editor to open. NULL when the source has no editor. */
    sourcePath: text("source_path"),
    /** Whereabouts in the source: "Body", "Body · button", "Abstract", "Links". */
    context: text("context").notNull(),
    excerpt: text("excerpt").notNull().default(""),
    seenAt: timestamp("seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("content_link_occurrences_place_key").on(t.linkId, t.source, t.sourceId, t.context),
    index("content_link_occurrences_link_idx").on(t.linkId),
    index("content_link_occurrences_seen_idx").on(t.seenAt),
  ],
);

// `LinkSource` and its labels live in lib/link-check.ts, NOT here: the admin
// island renders the label on every row and cannot import a module that pulls
// in Drizzle (docs/conventions.md, "Shared vocabulary lives in client-safe `lib/`"). Same
// reason `SitePageContent` sits in lib/site-blocks.ts rather than in
// schema/website.ts.
