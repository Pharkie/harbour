import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import type { KeyGrants } from "../../lib/capabilities.js";

import { members } from "./members.js";

/**
 * API keys for AI agents (services/api-keys.ts). A key acts as the staff
 * member who made it, within their role.
 */

/** The "AI access" tick on a staff record: a row means a superadmin allowed
 *  this person to make keys. Deleting it stops their keys at once. */
export const aiAccess = pgTable("ai_access", {
  memberId: uuid("member_id")
    .primaryKey()
    .references(() => members.id, { onDelete: "cascade" }),
  grantedBy: uuid("granted_by").references(() => members.id, { onDelete: "set null" }),
  grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Only the SHA-256 of the secret is stored; `prefix` is its first characters,
 *  shown so the owner can tell keys apart. */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    secretHash: text("secret_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    /** Who paused it. Only that person or a superadmin resumes it, so the
     *  owner cannot lift a superadmin's pause. */
    pausedBy: uuid("paused_by").references(() => members.id, { onDelete: "set null" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    /** The key's own permissions (lib/api-key-grants.ts). The default is the
     *  core set, CORE_KEY_GRANTS. */
    grants: jsonb("grants")
      .$type<KeyGrants>()
      .notNull()
      .default({ "person.basic": "read", "person.membership": "read", events: "read" }),
  },
  (t) => [uniqueIndex("api_keys_secret_hash_unique").on(t.secretHash), index("api_keys_member_idx").on(t.memberId)],
);

/** EXPAND-CONTRACT: an agent's job of held changes, from before agents' calls
 *  ran at once (17 Nov 2026). Nothing writes it now; drop it with
 *  `api_key_holds` in a later release (docs/removed-features.md). */
export const apiKeyJobs = pgTable(
  "api_key_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    keyId: uuid("key_id")
      .notNull()
      .references(() => apiKeys.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    purpose: text("purpose").notNull(),
    request: text("request"),
    status: text("status").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
  },
  (t) => [index("api_key_jobs_key_idx").on(t.keyId, t.status), index("api_key_jobs_open_idx").on(t.createdAt).where(sql`${t.status} = 'open'`)],
);

/** Every request made with a key, read by the velocity and bulk limits
 *  (lib/api-key-limits.ts). Pruned after a week. */
export const apiKeyRequests = pgTable(
  "api_key_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    keyId: uuid("key_id")
      .notNull()
      .references(() => apiKeys.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    write: boolean("write").notNull(),
    sensitive: boolean("sensitive").notNull().default(false),
    /** The record a write touched, or the person a read opened (the hourly
     *  read cap), when the path names one. */
    record: text("record"),
    /** Each id in a write's longest body list, which the bulk limit counts
     *  as records beside `record`. Null when there were none. */
    items: text("items").array(),
    /** A held request its owner allowed, as it ran: logged, but counted
     *  toward none of the write budgets or the per-minute limit. */
    allowed: boolean("allowed").notNull().default(false),
    /** The job the agent sent it in, when it named one (`start_job`). */
    jobId: uuid("job_id").references(() => apiKeyJobs.id, { onDelete: "set null" }),
  },
  (t) => [index("api_key_requests_key_at_idx").on(t.keyId, t.at)],
);

/** EXPAND-CONTRACT: a request held for its owner, from before agents' calls
 *  ran at once (17 Nov 2026). Nothing writes it now: its pending rows are
 *  counted once on "By an agent" as dropped (services/agent-record.ts). Drop
 *  it in a later release (docs/removed-features.md). */
export const apiKeyHolds = pgTable(
  "api_key_holds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    keyId: uuid("key_id")
      .notNull()
      .references(() => apiKeys.id, { onDelete: "cascade" }),
    method: text("method").notNull(),
    path: text("path").notNull(),
    bodyHash: text("body_hash").notNull(),
    reason: text("reason").notNull(),
    /** What it would act on, in Harbour's own words, read from the database
     *  by id (services/api-key-targets.ts); null when the reason says it all. */
    target: text("target"),
    /** The owner's one line, "<key> wants to <line>", naming things as a
     *  person knows them (lib/hold-lines.ts); null on a hold made before it. */
    line: text("line"),
    /** Facts about the target a key cannot set: an event's bookings and the
     *  money a cancel refunds, a send's recipients, when a record was made. */
    facts: text("facts"),
    /** The records it acts on, to say when the same key changed one. */
    targetIds: text("target_ids").array().notNull().default([]),
    /** A digest of what it acts on when it was held (a campaign's subject,
     *  body, audience and recipients; an issue build). Released, it is checked
     *  again: a change voids the confirmation. Null when nothing is bound. */
    snapshot: text("snapshot"),
    /** What a hold shows as lists (lib/hold-detail.ts), beside its
     *  `facts`; null for every other hold. */
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    /** The person's ask in their own words, as the agent sent it with the
     *  tool's `request` (services/mcp-shared.ts): one line, at most 500
     *  characters, the key's words and never Harbour's. Null when none. */
    request: text("request"),
    /** The tool's arguments, which Allow runs (services/api-keys.ts
     *  `decideHold`); null on a hold made before Allow ran it. */
    args: jsonb("args").$type<Record<string, unknown>>(),
    /** What running it answered, for the agent's `held_requests`. */
    result: jsonb("result").$type<Record<string, unknown>>(),
    /** When Allow found what it acts on changed since the key asked: the
     *  facts are the new ones and the owner is asked again. */
    changedAt: timestamp("changed_at", { withTimezone: true }),
    /** pending → done (Allow ran it; `result`) or refused; void when the same
     *  request replaced it. `released` and `used` are a run in progress and
     *  holds from before Allow ran them. */
    status: text("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** The job it waits in (`apiKeyJobs`): unseen until the job is sent. */
    jobId: uuid("job_id").references(() => apiKeyJobs.id, { onDelete: "set null" }),
    /** Its number on the job's card, 1 to N, set when the job is sent. */
    jobPosition: integer("job_position"),
  },
  (t) => [index("api_key_holds_key_idx").on(t.keyId, t.status), index("api_key_holds_job_idx").on(t.jobId)],
);

/** The people a key's responses returned, for the hourly cap on distinct
 *  people (services/api-key-guard.ts `countPeopleRead`). `person` is a
 *  member's id, or `ticket:<id>` for a guest with no record. */
export const apiKeyPersonReads = pgTable(
  "api_key_person_reads",
  {
    keyId: uuid("key_id")
      .notNull()
      .references(() => apiKeys.id, { onDelete: "cascade" }),
    person: text("person").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.keyId, t.person] }), index("api_key_person_reads_key_at_idx").on(t.keyId, t.at)],
);

/** What AI agents changed, and what Harbour refused them (services/agent-changes.ts):
 *  one row per write a key made through a tool (`kind` "change"), and per call
 *  refused because Harbour keeps it to itself (`kind` "refused"). Read on
 *  /account/agents. `undo` holds what Undo puts back (services/agent-undo.ts),
 *  values included: cleared 30 days on, and when the person it names is
 *  erased. */
export const agentChanges = pgTable(
  "agent_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    kind: text("kind").$type<"change" | "refused">().notNull().default("change"),
    keyId: uuid("key_id").references(() => apiKeys.id, { onDelete: "set null" }),
    /** The key's name when it acted: kept when the key is deleted. */
    keyName: text("key_name").notNull(),
    ownerId: uuid("owner_id").references(() => members.id, { onDelete: "set null" }),
    tool: text("tool").notNull(),
    /** The person's ask, in the key's words (services/agent-request.ts). */
    request: text("request"),
    /** The record it acted on, by name, as Harbour calls it. */
    target: text("target"),
    /** The person it acted on, where it acted on one. */
    subjectId: uuid("subject_id").references(() => members.id, { onDelete: "set null" }),
    /** What it changed, in a line; for a refusal, the line the agent read. */
    line: text("line"),
    undo: jsonb("undo").$type<Record<string, unknown>>(),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    undoneBy: uuid("undone_by").references(() => members.id, { onDelete: "set null" }),
  },
  (t) => [index("agent_changes_owner_at_idx").on(t.ownerId, t.at), index("agent_changes_at_idx").on(t.at), index("agent_changes_subject_idx").on(t.subjectId)],
);

/** When each person last read /account/agents, for the account page's line of
 *  changes since (services/agent-record.ts `unseenAgentChanges`). */
export const agentChangesSeen = pgTable("agent_changes_seen", {
  memberId: uuid("member_id")
    .primaryKey()
    .references(() => members.id, { onDelete: "cascade" }),
  seenAt: timestamp("seen_at", { withTimezone: true }).notNull().defaultNow(),
});

/** The uploads an upload link may be for (services/agent-links.ts `UPLOAD_KINDS`). */
export type UploadFor = "website_file" | "person_photo" | "speaker_photo" | "event_picture" | "event_file" | "email_image" | "article_pdf" | "new_article_pdf" | "issue_pdf";

/**
 * A key's short-lived links (services/agent-links.ts): an UPLOAD link an agent
 * sends a file's bytes to, for `upload_file` to add to the library, and a
 * PREVIEW link that shows a page, draft or live, read-only. The token is
 * stored hashed; a link dies with its key.
 */
export const agentLinks = pgTable(
  "agent_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    purpose: text("purpose").$type<"upload" | "preview" | "download">().notNull(),
    tokenHash: text("token_hash").notNull(),
    keyId: uuid("key_id")
      .notNull()
      .references(() => apiKeys.id, { onDelete: "cascade" }),
    /** Preview: the page, and whether its draft or what the site shows. */
    pageId: uuid("page_id"),
    draft: boolean("draft"),
    /** Preview: drawn as a signed-in member sees it (null: as a visitor). */
    asMember: boolean("as_member"),
    /** Upload: the kind of upload and the record it is for, both set when the
     *  link is made (null on a link from before them: the library's). */
    uploadFor: text("upload_for").$type<UploadFor>(),
    recordId: uuid("record_id"),
    /** Upload: where the bytes wait, the type the sender gave, how many. */
    storageKey: text("storage_key"),
    contentType: text("content_type"),
    sizeBytes: integer("size_bytes"),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("agent_links_token_idx").on(t.tokenHash), index("agent_links_expires_idx").on(t.expiresAt)],
);
