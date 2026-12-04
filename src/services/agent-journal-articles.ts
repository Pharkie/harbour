import { and, inArray, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { journalArticles } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";
import { assertPublishedDay, day, hasReadable, wantedIssue, wantedSection, type IssueRow, type Named } from "./agent-journal-changes.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";

// MANY ARTICLES AT ONCE THROUGH A KEY (phase 3b): `bulk_update_articles`, the
// Journal list's bulk actions (POST /api/journal/bulk-update: an issue, an
// access, a section or a published date for every ticked article), and
// `delete_articles`, its bulk delete and the article page's Delete (POST
// /api/journal/bulk-delete, DELETE /api/journal/[id]). Each always held: the
// first can put many articles on the site at once (risk 2), the second can't
// be undone. Every article is named in the call's own list, so each counts
// toward the key's bulk limits (lib/api-key-limits.ts `items`), and each is
// filed "via key" on its own.
//
// 🛑 A BULK CHANGE DEPOSITS NOTHING, as on the screen: an article whose DOI
// Crossref holds keeps the issue and date it was sent until its next save, and
// the card says so. 🛑 A DELETED ARTICLE'S REGISTERED DOI IS NEVER WITHDRAWN:
// it leads to a page that is not there, and the card says that too.

/** The most articles one call names: each is on the card. */
export const MAX_KEY_ARTICLES = 50;
const JOURNAL = (): string => `${baseUrl()}/admin/journal`;

type Row = typeof journalArticles.$inferSelect;

/** The articles a call names, each once, in its order. Refused when one isn't
 *  in Harbour. */
async function namedArticles(body: Record<string, unknown>): Promise<Row[]> {
  const ids = Array.isArray(body.article_ids) ? [...new Set((body.article_ids as unknown[]).filter((x): x is string => typeof x === "string"))] : [];
  if (ids.length === 0) throw new ServiceError("invalid", "Name the articles by article_ids (from journal_articles).");
  if (ids.length > MAX_KEY_ARTICLES) throw new ServiceError("invalid", `A key names at most ${MAX_KEY_ARTICLES} articles in one call.`);
  const bad = ids.find((x) => !UUID_RE.test(x));
  if (bad) throw new ServiceError("not_found", `No article ${bad} in Harbour.`);
  const rows = await db.select().from(journalArticles).where(inArray(journalArticles.id, ids));
  const missing = ids.find((x) => !rows.some((r) => r.id === x));
  if (missing) throw new ServiceError("not_found", `No article ${missing} in Harbour: find them with journal_articles.`);
  return ids.map((x) => rows.find((r) => r.id === x)!);
}

// ── Bulk edit ────────────────────────────────────────────────────────────────

/** What the bulk change sets, resolved: undefined leaves it. */
type BulkPatch = { issue?: IssueRow | null; access?: "open" | "paywall"; section?: Named | null; date?: string | null };
type BulkRow = { row: Row; changes: string[]; dateAfter: string | null };
export type BulkPlan = { patch: BulkPatch; changing: BulkRow[]; already: Row[] };

async function bulkPatch(body: Record<string, unknown>): Promise<BulkPatch> {
  const patch: BulkPatch = {};
  const issue = await wantedIssue(body);
  if (issue !== undefined) patch.issue = issue;
  if (body.access === "open" || body.access === "paywall") patch.access = body.access;
  const section = await wantedSection(body);
  if (section !== undefined) patch.section = section;
  if (body.published_date !== undefined) patch.date = typeof body.published_date === "string" && body.published_date ? body.published_date : null;
  return patch;
}

/** What the patch changes on one article: the fields that differ. */
function rowChanges(row: Row, patch: BulkPatch): string[] {
  const out: string[] = [];
  if (patch.issue !== undefined && (row.issueId ?? null) !== (patch.issue?.id ?? null)) out.push("issue");
  if (patch.access !== undefined && row.access !== patch.access) out.push("access");
  if (patch.section !== undefined && (row.sectionId ?? null) !== (patch.section?.id ?? null)) out.push("section");
  if (patch.date !== undefined && day(row.publishedAt) !== patch.date) out.push("published date");
  return out;
}

/**
 * May `actor` make this change to these articles, as the Journal list's bulk
 * actions? Journal at Edit, as the screen. Then each article in Harbour, at
 * least one thing to set, a published date that is a real day, no article
 * dated onto the site with nothing to read, and at least one article it
 * changes.
 */
export async function assertBulkArticleChange(actor: Actor, body: Record<string, unknown>): Promise<BulkPlan> {
  assertSection(actor, "journal", "write");
  const rows = await namedArticles(body);
  const patch = await bulkPatch(body);
  if (Object.keys(patch).length === 0) throw new ServiceError("invalid", "Name what to set: issue, access, section or published_date.");
  if (patch.date) assertPublishedDay(patch.date);
  const changing: BulkRow[] = [];
  const already: Row[] = [];
  for (const row of rows) {
    const changes = rowChanges(row, patch);
    if (changes.length === 0) {
      already.push(row);
      continue;
    }
    const dateAfter = patch.date !== undefined ? patch.date : day(row.publishedAt);
    // Dated onto the site, it would offer readers (and buyers) nothing.
    if (patch.date && changes.includes("published date") && !(await hasReadable(row))) {
      throw new ServiceError("invalid", `The article ${row.id} has no PDF or full text yet, so it can't be dated onto the site. Leave it out, or add its PDF in Harbour first: ${JOURNAL()}/${row.id}`);
    }
    changing.push({ row, changes, dateAfter });
  }
  if (changing.length === 0) throw new ServiceError("invalid", "Every article named has that already.");
  return { patch, changing, already };
}

/** 🛑 IS THIS BULK CHANGE HELD? Only once it would show on the site: an
 *  article it names has a published date, or it gives them one. The list's
 *  bulk change never deposits with Crossref, so a change to articles that
 *  all stay off the site is ordinary. Read by the handler,
 *  never the agent (lib/mcp-tools/journal.ts `ARTICLES_LIVE_FLAG`). */
export async function bulkArticlesHeld(body: Record<string, unknown>): Promise<boolean> {
  if (typeof body.published_date === "string" && body.published_date) return true;
  const rows = await namedArticles(body).catch(() => null);
  // Ids it can't read are refused by the check the hold runs first.
  return rows === null || rows.some((r) => r.publishedAt !== null);
}

/** Make it, as the owner allowed: the Journal list's own bulk change, on the
 *  articles it changes, each filed "Changed a journal article" via the key. */
export async function bulkUpdateArticlesForKey(actor: Actor, body: Record<string, unknown>, held = true): Promise<{ updated: number; ids: string[]; unchanged: number }> {
  const plan = await assertBulkArticleChange(actor, body);
  if (!held && (await bulkArticlesHeld(body))) throw new ServiceError("invalid", "An article it names is on the site now, or would be. Send the call again.");
  const { bulkUpdateArticles } = await import("./journal.js");
  const { patch } = plan;
  const ids = plan.changing.map((c) => c.row.id);
  const updated = await bulkUpdateArticles(actor, ids, {
    ...(patch.issue !== undefined ? { issueId: patch.issue?.id ?? null } : {}),
    ...(patch.access !== undefined ? { access: patch.access } : {}),
    ...(patch.section !== undefined ? { sectionId: patch.section?.id ?? null } : {}),
    ...(patch.date !== undefined ? { publishedDate: patch.date ?? "" } : {}),
  });
  const { recordAudit } = await import("./audit.js");
  for (const c of plan.changing) {
    await recordAudit({ actor, action: "journal.article_changed", subjectLabel: c.row.title, detail: { articleId: c.row.id, fields: c.changes, doiDeposited: false, bulk: true } });
  }
  return { updated, ids, unchanged: plan.already.length };
}

// ── Delete ───────────────────────────────────────────────────────────────────

/** May `actor` delete these articles, as the Journal list's bulk delete?
 *  Journal at Edit, and each article in Harbour. */
export async function assertArticlesDelete(actor: Actor, body: Record<string, unknown>): Promise<Row[]> {
  assertSection(actor, "journal", "write");
  return namedArticles(body);
}

/** Delete them, as the owner allowed (`deleteArticles`, which takes their
 *  files from storage too), each filed "Deleted a journal article" via the
 *  key. */
export async function deleteArticlesForKey(actor: Actor, body: Record<string, unknown>): Promise<{ deleted: number; ids: string[] }> {
  const rows = await assertArticlesDelete(actor, body);
  const { deleteArticles } = await import("./journal.js");
  const deleted = await deleteArticles(actor, rows.map((r) => r.id));
  const { recordAudit } = await import("./audit.js");
  for (const r of rows) {
    await recordAudit({ actor, action: "journal.article_deleted", subjectLabel: r.title, detail: { articleId: r.id, doi: r.doi, doiStatus: r.doiStatus } });
  }
  return { deleted, ids: rows.map((r) => r.id) };
}
