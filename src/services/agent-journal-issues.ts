import { and, asc, eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { contributions, journalArticles, journalIssueCalls, journalIssues, journalSections, members, savedViews } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { londonDayKey } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { issueName } from "../lib/issue-name.js";
import { isCallTemplate, JOURNAL_CALL_CATEGORY } from "../lib/journal-calls.js";
import { ISSUE_ACTIONS, ISSUE_CALL_ACTIONS } from "../lib/mcp-tools/journal.js";
import { CALL_DATE_RE, callSendAt, callSendAtOn, CALL_OFFSETS, isCallOffset } from "../lib/scheduled-emails.js";
import { changedPart, QUOTED } from "./agent-changes.js";
import { assertPlain, assertPublishedDay, day } from "./agent-journal-changes.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";

// AN ISSUE THROUGH A KEY (phase 3b): `change_issue`, the Issues screen's Add
// (POST /api/journal/issues), the issue page's save, its running order and its
// Delete (PATCH, PUT …/articles and DELETE /api/journal/issues/[id]); and
// `issue_calls`, the issue page's calls for contributions (…/calls).
//
// CHANGE_ISSUE IS HELD ONCE LIVE (lib/mcp-tools/journal.ts `ISSUE_LIVE_FLAG`,
// set by the tool's handler from the issue, never by the agent): when the
// issue has a published date now or after (on the site, or going on with
// nobody looking again; only a dated issue deposits its DOI), or one of its
// articles is on the site (its pages name the issue). Deleting is always
// held: it can't be undone. The submissions deadline is `set_submissions_close`,
// which shows the calls it moves.
//
// ISSUE_CALLS IS ALWAYS HELD: each call is an email on its way to a saved view
// (risk 2). 🛑 A key never sends one to a view that narrows nothing, and a
// view's name is anybody's words: quoted, with whose view it is.

const ISSUES = (): string => `${baseUrl()}/admin/journal`;
const issueInHarbour = (id: string): string => `${baseUrl()}/admin/journal/issues/${id}`;
const CALL_CATEGORY = JOURNAL_CALL_CATEGORY as "journal";

type IssueFull = typeof journalIssues.$inferSelect;
type IssueArticle = { id: string; title: string; sectionId: string | null; section: string | null; publishedAt: Date | null; doi: string | null; doiStatus: string | null };
export type IssueAction = (typeof ISSUE_ACTIONS)[number];

async function issueRow(id: string | null): Promise<IssueFull | null> {
  if (!id || !UUID_RE.test(id)) return null;
  const [row] = await db.select().from(journalIssues).where(eq(journalIssues.id, id)).limit(1);
  return row ?? null;
}

/** Its articles in running order, as the issue screen and the public contents
 *  page order them (`getIssueForAdmin`). */
async function articlesOf(issueId: string): Promise<IssueArticle[]> {
  return db
    .select({ id: journalArticles.id, title: journalArticles.title, sectionId: journalArticles.sectionId, section: journalSections.title, publishedAt: journalArticles.publishedAt, doi: journalArticles.doi, doiStatus: journalArticles.doiStatus })
    .from(journalArticles)
    .leftJoin(journalSections, eq(journalSections.id, journalArticles.sectionId))
    .where(eq(journalArticles.issueId, issueId))
    .orderBy(asc(journalSections.position), asc(journalArticles.tocPosition), asc(journalArticles.createdAt));
}

const textOf = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** What an edit asks for, only where it differs from the issue now. */
type IssueEdit = { volume?: number; number?: number; title?: { before: string; after: string }; editors?: { before: string; after: string }; date?: { before: string | null; after: string | null } };

function editOf(row: IssueFull, body: Record<string, unknown>): IssueEdit {
  const out: IssueEdit = {};
  if (typeof body.volume === "number" && body.volume !== row.volume) out.volume = body.volume;
  if (typeof body.number === "number" && body.number !== row.number) out.number = body.number;
  for (const f of ["title", "editors"] as const) {
    if (body[f] === undefined) continue;
    const before = row[f] ?? "";
    const after = textOf(body[f]);
    if (before !== after) out[f] = { before, after };
  }
  if (body.published_date !== undefined) {
    const after = typeof body.published_date === "string" && body.published_date ? body.published_date : null;
    if (day(row.publishedAt) !== after) out.date = { before: day(row.publishedAt), after };
  }
  return out;
}

/** The issue's date as the call would leave it. */
const dateAfterOf = (row: IssueFull | null, body: Record<string, unknown>): string | null => {
  if (body.published_date === undefined) return row ? day(row.publishedAt) : null;
  return typeof body.published_date === "string" && body.published_date ? body.published_date : null;
};

/**
 * Whether this call is held: always to delete; otherwise when the issue has
 * a published date now or after (on the site, or on its day: a scheduled
 * issue goes on with nobody looking again, and only a dated one deposits its
 * DOI), or one of its articles has a published date, now or ahead (its page
 * names the issue, and a scheduled one goes on with nobody looking again).
 * Read by the tool's handler from Harbour's records, never taken from the
 * agent.
 */
export async function issueChangeHeld(body: Record<string, unknown>): Promise<boolean> {
  if (body.action === "delete") return true;
  const row = await issueRow(typeof body.issue_id === "string" ? body.issue_id : null);
  // Dated at all: on the site now, or on its day with nobody looking again.
  if (dateAfterOf(row, body) !== null) return true;
  if (!row) return false;
  if (row.publishedAt) return true;
  return (await articlesOf(row.id)).some((a) => a.publishedAt !== null);
}

function assertIssueWords(field: "title" | "editors", before: string, after: string, inHarbour: string): void {
  assertPlain(`issue's ${field}`, before, after);
  const part = !before ? { before: "", after } : !after ? { before, after: "" } : changedPart(before, after);
  if (part.before.length > QUOTED || part.after.length > QUOTED) throw new ServiceError("invalid", `That changes too much of the issue's ${field} to show its owner in full. Change at most ${QUOTED} characters in one place per call, or change it in Harbour: ${inHarbour}`);
}

export type IssuePlan =
  | { action: "create"; volume: number; number: number; title: string; date: string | null }
  | { action: "edit"; row: IssueFull; edit: IssueEdit; deposits: boolean }
  | { action: "reorder"; row: IssueFull; order: IssueArticle[] }
  | { action: "delete"; row: IssueFull };

/**
 * May `actor` make this change to an issue, as asked? Journal at Edit, as the
 * Issues screen. Then: a new issue's volume and number free, its title plain;
 * an edit that changes something, its words plain and short enough to show
 * in full, its date a real day after submissions close (`updateIssue`'s own
 * rule); a running order naming every article once and keeping each section
 * together (`reorderIssueArticles`' own rules), different from now; a delete
 * of an issue with no call for contributions still to go (its campaign would
 * stay scheduled in Emails).
 */
export async function assertIssueChange(actor: Actor, body: Record<string, unknown>): Promise<IssuePlan> {
  assertSection(actor, "journal", "write");
  const action = body.action;
  if (!(ISSUE_ACTIONS as readonly unknown[]).includes(action)) throw new ServiceError("invalid", `Say what to do: ${ISSUE_ACTIONS.join(", ")}.`);
  const id = typeof body.issue_id === "string" ? body.issue_id : null;
  if (action === "create") {
    if (id) throw new ServiceError("invalid", "A new issue has no issue_id: leave it out.");
    const volume = Number(body.volume);
    const number = Number(body.number);
    if (!Number.isInteger(volume) || !Number.isInteger(number) || volume < 1 || number < 1) throw new ServiceError("invalid", "Give a new issue its volume and number.");
    const { assertIssueNumberFree } = await import("./journal.js");
    await assertIssueNumberFree(volume, number, null);
    const title = textOf(body.title);
    if (title) assertIssueWords("title", "", title, ISSUES());
    const date = dateAfterOf(null, body);
    if (date) assertPublishedDay(date);
    if (body.editors !== undefined) throw new ServiceError("invalid", "Add the issue first, then its editors with action edit.");
    return { action, volume, number, title, date };
  }
  const row = await issueRow(id);
  if (!row) throw new ServiceError("not_found", "No issue with that issue_id in Harbour: journal_issues lists them.");
  const inHarbour = issueInHarbour(row.id);

  if (action === "edit") {
    const edit = editOf(row, body);
    if (Object.keys(edit).length === 0) throw new ServiceError("invalid", "Name at least one thing to change, different from what the issue has now. The day submissions close is set_submissions_close.");
    if (edit.volume !== undefined || edit.number !== undefined) await (await import("./journal.js")).assertIssueNumberFree(edit.volume ?? row.volume, edit.number ?? row.number, row.id);
    if (edit.title) assertIssueWords("title", edit.title.before, edit.title.after, inHarbour);
    if (edit.editors) assertIssueWords("editors", edit.editors.before, edit.editors.after, inHarbour);
    if (edit.date?.after) {
      assertPublishedDay(edit.date.after);
      if (row.submissionsCloseAt && row.submissionsCloseAt.getTime() >= new Date(`${edit.date.after}T00:00:00Z`).getTime()) throw new ServiceError("invalid", "Submissions have to close before the issue is published.");
    }
    // The issue page's save deposits its own DOI again when it has one and a
    // date (services/doi.ts `depositIssue`).
    const deposits = Boolean(row.doi) && dateAfterOf(row, body) !== null;
    return { action, row, edit, deposits };
  }

  if (action === "reorder") {
    const held = await articlesOf(row.id);
    const ids = Array.isArray(body.article_ids) ? (body.article_ids as unknown[]).map(String) : [];
    if (held.length === 0) throw new ServiceError("invalid", "This issue holds no articles to order.");
    if (new Set(ids).size !== ids.length) throw new ServiceError("invalid", "That order names an article twice.");
    if (ids.length !== held.length || held.some((a) => !ids.includes(a.id))) throw new ServiceError("invalid", "That order is missing an article, or names one not in the issue. Send every article in the issue (journal_issues), in the order it should read.");
    const order = ids.map((x) => held.find((a) => a.id === x)!);
    const seen = new Set<string>();
    let previous: string | null | undefined;
    for (const a of order) {
      const section = a.sectionId ?? "";
      if (section !== previous && seen.has(section)) throw new ServiceError("invalid", "That order splits a section in two. Articles move within their section.");
      seen.add(section);
      previous = section;
    }
    if (order.every((a, i) => a.id === held[i]!.id)) throw new ServiceError("invalid", "That is the order the issue has now.");
    return { action, row, order };
  }

  // Delete. Its unsent calls would leave their campaigns scheduled in Emails.
  const [call] = await db.select({ id: journalIssueCalls.id }).from(journalIssueCalls).where(and(eq(journalIssueCalls.issueId, row.id), sql`${journalIssueCalls.sentAt} is null`)).limit(1);
  if (call) throw new ServiceError("invalid", "This issue has calls for contributions still to go. Remove them first with issue_calls.");
  return { action: "delete", row };
}

/** Make it, as asked (and, once live, as the owner allowed): the Issues
 *  screen's own services, then the issue's DOI queued as the issue page's
 *  save queues it. Filed via the key. Run unheld only while the issue is off
 *  the site: one gone live since is the owner's to allow. */
export async function changeIssueForKey(actor: Actor, body: Record<string, unknown>, held: boolean): Promise<{ id: string; action: IssueAction; issue: string; deposited: boolean }> {
  const plan = await assertIssueChange(actor, body);
  if (!held && (await issueChangeHeld(body))) throw new ServiceError("invalid", "The issue is on the site now, or would be. Send the call again.");
  const journal = await import("./journal.js");
  const { recordAudit } = await import("./audit.js");
  if (plan.action === "create") {
    const made = await journal.createIssue(actor, { volume: plan.volume, number: plan.number, title: plan.title, publishedDate: plan.date ?? undefined });
    const name = issueName(plan);
    await recordAudit({ actor, action: "journal.issue_added", subjectLabel: name, detail: { issueId: made.id, published: plan.date, ...(plan.title ? { title: plan.title } : {}) } });
    return { id: made.id, action: "create", issue: name, deposited: false };
  }
  const name = issueName(plan.row);
  if (plan.action === "edit") {
    const { edit } = plan;
    await journal.updateIssue(actor, plan.row.id, {
      ...(edit.volume !== undefined ? { volume: edit.volume } : {}),
      ...(edit.number !== undefined ? { number: edit.number } : {}),
      ...(edit.title ? { title: edit.title.after } : {}),
      ...(edit.editors ? { editors: edit.editors.after } : {}),
      ...(edit.date ? { publishedDate: edit.date.after ?? "" } : {}),
    });
    if (plan.deposits) {
      const { depositIssue } = await import("./doi.js");
      await depositIssue(actor, plan.row.id);
    }
    await recordAudit({ actor, action: "journal.issue_changed", subjectLabel: name, detail: { issueId: plan.row.id, fields: Object.keys(edit), doiDeposited: plan.deposits, ...(edit.title ? { title: edit.title.after } : {}), ...(edit.editors ? { editors: edit.editors.after } : {}) } });
    return { id: plan.row.id, action: "edit", issue: name, deposited: plan.deposits };
  }
  if (plan.action === "reorder") {
    await journal.reorderIssueArticles(actor, plan.row.id, plan.order.map((a) => a.id));
    await recordAudit({ actor, action: "journal.issue_reordered", subjectLabel: name, detail: { issueId: plan.row.id, articleIds: plan.order.map((a) => a.id) } });
    return { id: plan.row.id, action: "reorder", issue: name, deposited: false };
  }
  await journal.deleteIssue(actor, plan.row.id);
  await recordAudit({ actor, action: "journal.issue_deleted", subjectLabel: name, detail: { issueId: plan.row.id, doi: plan.row.doi, doiStatus: plan.row.doiStatus } });
  return { id: plan.row.id, action: "delete", issue: name, deposited: false };
}

// ── Calls for contributions ──────────────────────────────────────────────────

type CallRow = typeof journalIssueCalls.$inferSelect;
type View = { id: string; name: string; filter: unknown };
export type IssueCallPlan =
  | { action: "add"; row: IssueFull; closeDay: string; offsetDays: number; template: string; view: View; sendAt: Date }
  | { action: "change"; row: IssueFull; call: CallRow; template: string; sendAt: Date; sendDate: string | null }
  | { action: "remove"; row: IssueFull; call: CallRow };

async function callOf(issueId: string, body: Record<string, unknown>): Promise<CallRow> {
  const id = typeof body.call_id === "string" ? body.call_id : "";
  const [call] = UUID_RE.test(id) ? await db.select().from(journalIssueCalls).where(and(eq(journalIssueCalls.id, id), eq(journalIssueCalls.issueId, issueId))).limit(1) : [];
  if (!call) throw new ServiceError("not_found", "No such call for contributions on this issue: journal_issues lists an issue's calls.");
  if (call.sentAt) throw new ServiceError("invalid", "This call has been sent, and stays as a record of it.");
  return call;
}

/** The key of the view a new call goes to: the one named, else the journal
 *  settings' default, else null for the shipped "Active members". The card
 *  (`issueCallSubject`) and the check (`callView`) both read it here. */
async function callViewKey(body: Record<string, unknown>): Promise<{ asked: string; key: string }> {
  const asked = typeof body.audience === "string" ? body.audience.trim() : "";
  const { journalCallDefaults } = await import("./settings.js");
  return { asked, key: asked || (await journalCallDefaults()).audienceKey || "" };
}

/** The view a new call goes to (`callViewKey`), among those the issue page
 *  offers this actor. A default the page doesn't offer them is refused, never
 *  swapped for another view. */
async function callView(actor: Actor, body: Record<string, unknown>): Promise<View> {
  const { listJournalCallAudiences, viewNarrowsNothing } = await import("./campaigns-audience.js");
  const offered = await listJournalCallAudiences(actor, CALL_CATEGORY);
  const { asked, key } = await callViewKey(body);
  if (!asked && key && !offered.some((a) => a.key === key)) throw new ServiceError("invalid", "The journal's default view for calls is not one you can send to. Give audience, a view from journal_issues' call_audiences.");
  const NARROWS_NOTHING = "A key can't send a call to that view: it narrows nothing, so it is everyone. Choose another, or add the call in Harbour.";
  const askedId = asked.startsWith("view:") ? asked.slice("view:".length) : "";
  if (UUID_RE.test(askedId)) {
    const [v] = await db.select({ filter: savedViews.filter }).from(savedViews).where(eq(savedViews.id, askedId)).limit(1);
    if (v && viewNarrowsNothing(v.filter)) throw new ServiceError("invalid", NARROWS_NOTHING);
  }
  const found = key ? offered.find((a) => a.key === key) : offered.find((a) => a.name === "Active members" && a.scope === "system");
  if (!found || !found.key.startsWith("view:")) throw new ServiceError("invalid", 'Give audience, the key of a saved view ("view:…") from journal_issues\' call_audiences.');
  const [view] = await db.select({ id: savedViews.id, name: savedViews.name, filter: savedViews.filter }).from(savedViews).where(eq(savedViews.id, found.key.slice("view:".length))).limit(1);
  if (!view || viewNarrowsNothing(view.filter)) throw new ServiceError("invalid", NARROWS_NOTHING);
  return view;
}

/**
 * May `actor` change this issue's calls for contributions, as asked? Journal
 * at Edit, as the issue page. Then: a new call at one of the offered times,
 * still ahead, to a view the page offers (never one that narrows nothing),
 * not one the issue has already; a call of this issue not yet sent, moved to
 * a day still ahead and no later than submissions close, or another email.
 */
export async function assertIssueCallChange(actor: Actor, body: Record<string, unknown>, now: Date = new Date()): Promise<IssueCallPlan> {
  assertSection(actor, "journal", "write");
  const action = body.action;
  if (!(ISSUE_CALL_ACTIONS as readonly unknown[]).includes(action)) throw new ServiceError("invalid", `Say what to do: ${ISSUE_CALL_ACTIONS.join(", ")}.`);
  const row = await issueRow(typeof body.issue_id === "string" ? body.issue_id : null);
  if (!row) throw new ServiceError("not_found", "No issue with that issue_id in Harbour: journal_issues lists them.");
  const closeDay = row.submissionsCloseAt ? londonDayKey(row.submissionsCloseAt) : null;
  const template = typeof body.template === "string" ? body.template : undefined;
  if (template !== undefined && !isCallTemplate(template)) throw new ServiceError("invalid", "Give template as call or reminder.");
  const { journalCallDefaults } = await import("./settings.js");
  const { sendAtTime } = await journalCallDefaults();

  if (action === "add") {
    if (!closeDay) throw new ServiceError("invalid", "Set when submissions close first (set_submissions_close): calls count back from that day.");
    const offsetDays = typeof body.offset_days === "number" ? body.offset_days : NaN;
    if (!isCallOffset(offsetDays)) throw new ServiceError("invalid", `Give offset_days, the days before submissions close it goes: one of ${CALL_OFFSETS.map((o) => o.days).join(", ")}.`);
    const sendAt = callSendAt(closeDay, offsetDays, sendAtTime);
    if (sendAt.getTime() <= now.getTime()) throw new ServiceError("invalid", "That time has already passed for this issue.");
    const view = await callView(actor, body);
    const kind = template ?? "call";
    const [same] = await db
      .select({ id: journalIssueCalls.id })
      .from(journalIssueCalls)
      .where(and(eq(journalIssueCalls.issueId, row.id), eq(journalIssueCalls.kind, kind), eq(journalIssueCalls.offsetDays, offsetDays), sql`${journalIssueCalls.sentAt} is null`))
      .limit(1);
    if (same) throw new ServiceError("invalid", "This issue has that call already.");
    return { action, row, closeDay, offsetDays, template: kind, view, sendAt };
  }
  const call = await callOf(row.id, body);
  if (action === "remove") return { action, row, call };

  if (!closeDay) throw new ServiceError("invalid", "This issue has no submissions deadline, so its calls can't be moved.");
  const sendDate = typeof body.send_date === "string" ? body.send_date : null;
  let sendAt = call.sendAt;
  if (sendDate !== null) {
    if (!CALL_DATE_RE.test(sendDate) || Number.isNaN(Date.parse(`${sendDate}T12:00:00Z`))) throw new ServiceError("invalid", "Give send_date as YYYY-MM-DD.");
    sendAt = callSendAtOn(sendDate, sendAtTime);
    if (londonDayKey(sendAt) > closeDay) throw new ServiceError("invalid", "A call has to go out before submissions close.");
  }
  if (sendAt.getTime() <= now.getTime()) throw new ServiceError("invalid", "That time has already passed for this issue.");
  const kind = template ?? call.kind;
  if (kind === call.kind && sendAt.getTime() === call.sendAt.getTime()) throw new ServiceError("invalid", "Name a different day (send_date) or email (template) from what the call has now.");
  return { action: "change", row, call, template: kind, sendAt, sendDate };
}

/** Make it, as the owner allowed: the issue page's own services, which file
 *  "Scheduled", "Changed" or "Removed a call for contributions" via the key. */
export async function changeIssueCallsForKey(actor: Actor, body: Record<string, unknown>): Promise<{ issue_id: string; action: string; call_id: string }> {
  const plan = await assertIssueCallChange(actor, body);
  const calls = await import("./journal-calls.js");
  if (plan.action === "add") {
    const made = await calls.addIssueCall(actor, plan.row.id, plan.offsetDays, `view:${plan.view.id}`, plan.template);
    return { issue_id: plan.row.id, action: "add", call_id: made.id };
  }
  if (plan.action === "remove") {
    const done = await calls.removeIssueCall(actor, plan.call.id);
    if (!done.ok) throw new ServiceError("not_found", "No such call for contributions.");
    return { issue_id: plan.row.id, action: "remove", call_id: plan.call.id };
  }
  const done = await calls.updateIssueCall(actor, plan.call.id, { ...(plan.sendDate ? { sendAtDate: plan.sendDate } : {}), template: plan.template });
  if (!done.ok) throw new ServiceError("invalid", "That call could not be changed: it may have been sent.");
  return { issue_id: plan.row.id, action: "change", call_id: plan.call.id };
}
