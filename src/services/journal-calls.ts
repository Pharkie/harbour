import { and, asc, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { journalIssueCalls, journalIssues, savedViews } from "../db/schema/index.js";
import { roleCan } from "../lib/capabilities.js";
import { isEmailCategory, type EmailCategory } from "../lib/email-prefs.js";
import { baseUrl } from "../lib/env.js";
import { londonDayKey } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { issueRef } from "../lib/issue-name.js";
import { callOffsetLabel, formatCallDate } from "../lib/scheduled-emails.js";
import { callTemplate, JOURNAL_CALL_CATEGORY, JOURNAL_CALL_TEMPLATES } from "../lib/journal-calls.js";
import { mailbox } from "../lib/org.js";
import type { SystemEmailKey } from "../lib/system-email-templates.js";
import { assertSection, type Actor } from "./authz.js";
import { listJournalCallAudiences, sendJournalCallCampaign } from "./campaigns.js";
import type { EmailBlock } from "./email-templates.js";
import { addCall, callMovesPreview, callSeedTimes, callsPreview, listCalls, removeCall, runCall, sweepCalls, syncCalls, updateCall, type CallDef, type CallMove, type CallRow, type CallsPreview } from "./scheduled-emails.js";
import { journalCallDefaults } from "./settings.js";
import { staffToNotify } from "./staff-notifications.js";
import { copyBlocks, sendSystemEmail, systemEmailCopy } from "./system-emails.js";

// Calls for contributions to the journal: emails scheduled against an
// issue's submissions deadline, through the one scheduled-email module
// (services/scheduled-emails.ts). What is the journal's own is here: the words,
// the audience an editor picks, the journal's section as the authority to send,
// the Society's send-time setting, and the notice to staff when a deadline
// schedules them.
//
// 🛑 THE SEND IS GATED ON `journal:write`, NOT ON EMAILS. A journal admin has
// `emails: "none"`, so the campaign path's own gate would refuse the send at
// fire time; `sendJournalCallCampaign` is the same send body behind the
// journal's gate, re-asked when it fires, so an editor who has left the journal
// cannot send and the row reads "Needs a journal admin".

const BASE = baseUrl();

/** Where a contributor is sent. Code-controlled, like every system-email CTA:
 *  the office edits the button's label, never its destination. */
const CONTRIBUTORS_URL = `${BASE}/journal/for-contributors`;

/** The audience a call falls back to when the defaults name none: the shipped
 *  system view. NOT "Everyone", which campaigns.ts refuses to offer at all. */
const AUDIENCE_VIEW_NAME = "Active members";

const CALL_CATEGORY: EmailCategory = isEmailCategory(JOURNAL_CALL_CATEGORY) ? JOURNAL_CALL_CATEGORY : "newsletter";

type Issue = { id: string; closeDay: string | null; label: string; volume: number | null; number: number | null; submissionsCloseAt: Date | null };

async function loadIssue(id: string): Promise<Issue | null> {
  if (!UUID_RE.test(id)) return null;
  const [iss] = await db.select().from(journalIssues).where(eq(journalIssues.id, id)).limit(1);
  if (!iss) return null;
  const close = iss.submissionsCloseAt;
  return { id: iss.id, closeDay: close ? londonDayKey(close) : null, label: issueRef(iss), volume: iss.volume, number: iss.number, submissionsCloseAt: close };
}

/** Catalogued copy → campaign blocks. A blank line is a paragraph break, the
 *  way it is in every other editable body. */
export function callBlocks(copy: { heading: string; body: string; ctaLabel: string | null }): EmailBlock[] {
  return copyBlocks(copy, CONTRIBUTORS_URL);
}

const JOURNAL: CallDef<Issue> = {
  kind: "journal-call",
  table: journalIssueCalls,
  parentColumn: journalIssueCalls.issueId,
  parentKey: "issueId",
  auditPrefix: "journal",
  templates: JOURNAL_CALL_TEMPLATES,
  offsetLabel: callOffsetLabel,
  says: {
    unknown: "Unknown issue",
    noClose: "Set when submissions close before adding a call.",
    passed: "That time has already passed for this issue.",
    afterClose: "An email asking for contributions has to go out before submissions close.",
    noAudience: "Choose an audience for the call.",
  },
  load: loadIssue,
  gate: (actor, level) => assertSection(actor, "journal", level),
  settings: journalCallDefaults,
  /** The defaults' choice if it is still offerable, else the shipped system
   *  view. Null when neither resolves: then nothing is created rather than a
   *  call addressed to everybody. */
  audience: async (actor, key) => {
    const offered = await listJournalCallAudiences(actor, CALL_CATEGORY);
    const aud = (key ? offered.find((a) => a.key === key) : undefined) ?? offered.find((a) => a.name === AUDIENCE_VIEW_NAME);
    return aud ? { viewId: aud.key.slice("view:".length), name: aud.name } : null;
  },
  keepsAudience: true,
  category: CALL_CATEGORY,
  // The journal's own mailbox, so the call is signed by the journal.
  fromAddress: mailbox("journal"),
  words: async (issue, template) => {
    const copy = await systemEmailCopy(callTemplate(template).systemEmailKey as SystemEmailKey, {
      issue: issueRef(issue),
      deadline: formatCallDate(issue.submissionsCloseAt!),
    });
    return { subject: copy.subject, blocks: callBlocks(copy) };
  },
  canSend: (who) => roleCan(who, "journal", "write"),
  send: (scheduler, campaignId) => sendJournalCallCampaign(scheduler, campaignId),
  afterSeed: async (actor, issue, now) => notifyCallsScheduled(issue, await listIssueCalls(actor, issue.id, now)),
};

export type JournalCallRow = CallRow;

/** An issue's calls, as the issue screen draws them. */
export async function listIssueCalls(actor: Actor, issueId: string, now: Date = new Date()): Promise<JournalCallRow[]> {
  assertSection(actor, "journal", "read");
  const issue = await loadIssue(issueId);
  return issue ? listCalls(JOURNAL, issue, now) : [];
}

/** The deadline has been set or moved. Called from `updateIssue`, which has
 *  already gated `journal:write`; the actor becomes the name the calls send in. */
export async function syncIssueCalls(actor: Actor, issueId: string, previousCloseAt: Date | null, now: Date = new Date()): Promise<void> {
  await syncCalls(JOURNAL, actor, issueId, previousCloseAt !== null, now);
}

/** For a held keyed request: what a call to this issue would do. The
 *  audience is the one named, else the defaults', else the shipped view,
 *  read by id with no actor (`callsPreview`). */
export async function issueCallsPreview(issueId: string, audienceKey: string | null): Promise<CallsPreview | null> {
  const key = audienceKey || (await journalCallDefaults()).audienceKey;
  const viewId = key?.startsWith("view:") ? key.slice("view:".length) : null;
  const [named] = viewId && UUID_RE.test(viewId) ? await db.select({ viewId: savedViews.id, name: savedViews.name }).from(savedViews).where(eq(savedViews.id, viewId)).limit(1) : [];
  const [shipped] = named ? [] : await db.select({ viewId: savedViews.id, name: savedViews.name }).from(savedViews).where(and(eq(savedViews.name, AUDIENCE_VIEW_NAME), eq(savedViews.scope, "system"))).limit(1);
  return callsPreview(JOURNAL, issueId, named ?? shipped ?? null);
}

/** For a held keyed request: what moving this issue's closing day to
 *  `closeDay` would do to each unsent call (`callMovesPreview`). */
export async function issueCallMoves(issueId: string, closeDay: string): Promise<CallMove[]> {
  return callMovesPreview(JOURNAL, issueId, closeDay);
}

/** When each call setting this issue's first closing day to `closeDay` would
 *  create would send (`callSeedTimes`): empty once it has a day or any call. */
export async function issueCallSeeds(issueId: string, closeDay: string, now: Date = new Date()): Promise<Date[]> {
  return callSeedTimes(JOURNAL, issueId, closeDay, now);
}

export async function addIssueCall(actor: Actor, issueId: string, offsetDays: number, audienceKey: string, template: string): Promise<{ id: string }> {
  return addCall(JOURNAL, actor, issueId, offsetDays, template, audienceKey);
}

export async function updateIssueCall(actor: Actor, callId: string, input: { sendAtDate?: string; template?: string }): Promise<{ ok: boolean }> {
  return updateCall(JOURNAL, actor, callId, input);
}

export async function removeIssueCall(actor: Actor, callId: string): Promise<{ ok: boolean }> {
  return removeCall(JOURNAL, actor, callId);
}

export async function runJournalCall(callId: string, sendAtMs: number, now?: Date): Promise<void> {
  return runCall(JOURNAL, callId, sendAtMs, now);
}

export async function sweepDueJournalCalls(now: Date = new Date()): Promise<number> {
  return sweepCalls(JOURNAL, now);
}

/**
 * "This issue is out — set up the next one."
 *
 * 🛑 A PROCESS RULE MADE INTO A CONTROL: the next issue is set up as soon as the
 * current one is published. It appears only on a PUBLISHED issue, and only
 * while the next issue has no deadline of its own, so it stops asking the
 * moment it has been done.
 */
export type NextIssueNudge = { show: boolean; issueId: string | null; label: string };

export async function nextIssueNudge(actor: Actor, issueId: string, now: Date = new Date()): Promise<NextIssueNudge> {
  assertSection(actor, "journal", "read");
  const none: NextIssueNudge = { show: false, issueId: null, label: "" };
  if (!UUID_RE.test(issueId)) return none;
  const [iss] = await db.select().from(journalIssues).where(eq(journalIssues.id, issueId)).limit(1);
  if (!iss?.publishedAt || iss.publishedAt.getTime() > now.getTime()) return none;

  const candidates = await db.select().from(journalIssues).orderBy(asc(journalIssues.createdAt));
  const upcoming = candidates.filter((c) => c.id !== iss.id && (!c.publishedAt || c.publishedAt.getTime() > now.getTime()));
  const next = upcoming[upcoming.length - 1];
  // Already done: it has a deadline, so its calls are scheduled.
  if (next?.submissionsCloseAt) return none;
  return next ? { show: true, issueId: next.id, label: issueRef(next) } : { show: true, issueId: null, label: "" };
}

/**
 * Tell the staff who asked that an issue's calls are scheduled: ONE email per
 * issue, not one per call. Best-effort: a notice that fails must not undo the
 * scheduling, which is already committed.
 */
async function notifyCallsScheduled(issue: Issue, calls: JournalCallRow[]): Promise<void> {
  if (calls.length === 0) return;
  try {
    const staff = await staffToNotify("journal-call-ready");
    if (staff.length === 0) return;
    const when = calls.map((c) => `${c.templateLabel}: ${formatCallDate(new Date(c.sendAt))} to ${c.audienceLabel}`).join("; ");
    for (const person of staff) {
      await sendSystemEmail("journal-call-ready", person.email, {
        vars: { issue: issue.label, deadline: formatCallDate(issue.submissionsCloseAt!), what: when },
        ctaUrl: `${BASE}/admin/journal/issues/${issue.id}?tab=emails`,
      });
    }
  } catch (err) {
    console.error("[journal-calls] could not notify staff about", issue.id, err);
  }
}
