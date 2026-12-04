import { and, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventProposalCalls, events, savedViews } from "../db/schema/index.js";
import { roleCanEvent } from "../lib/capabilities.js";
import { CONFERENCE_CALL_CATEGORY, CONFERENCE_CALL_TEMPLATES, CONFERENCE_CALL_VIEW, conferenceCallHold, conferenceCallOffsetLabel, conferenceCallTemplate, DEFAULT_CONFERENCE_CALLS } from "../lib/conference-calls.js";
import { isEmailCategory, type EmailCategory } from "../lib/email-prefs.js";
import { baseUrl } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";
import { mailbox } from "../lib/org.js";
import { DEFAULT_SEND_AT_TIME, formatCallDate } from "../lib/scheduled-emails.js";
import type { SystemEmailKey } from "../lib/system-email-templates.js";
import { ServiceError, type Actor } from "./authz.js";
import { liveViewReach, sendConferenceCallCampaign } from "./campaigns.js";
import { assertEventAccess } from "./event-access.js";
import { activeQuestions } from "./forms.js";
import { addCall, callMovesPreview, callsPreview, listCalls, removeCall, runCall, sweepCalls, syncCalls, updateCall, type CallDef, type CallMove, type CallRow, type CallsPreview, type CallTable } from "./scheduled-emails.js";
import { copyBlocks, systemEmailCopy } from "./system-emails.js";

// A conference's call for proposals, emailed on a schedule through the one
// scheduled-email module (services/scheduled-emails.ts), anchored on the day
// the call closes (`events.proposals_close_on`). What is the conference's own:
//
//  · NO AUDIENCE PICKER. The call goes to members who get Events emails
//    (lib/conference-calls.ts). The organiser has no member list and no Emails
//    section, so they are told how many and never who.
//  · THE CALL MUST BE OPEN WHEN IT SENDS. An email inviting proposals to an
//    unpublished event, or to a form with no questions, would send the
//    membership to a page with nothing on it, so the send waits ("On hold") and
//    the daily net sends it once the call opens.
//  · The authority to send is write access to THIS event, re-asked when it
//    fires (`sendConferenceCallCampaign`), so an organiser can cause a send for
//    a conference and nothing else.

const BASE = baseUrl();

/** Where the button goes: the conference's own proposal form. Code-controlled,
 *  like every system-email CTA; the office edits the label, never this. */
const proposeUrl = (slug: string): string => `${BASE}/events/${encodeURIComponent(slug)}/propose`;

const CATEGORY: EmailCategory = isEmailCategory(CONFERENCE_CALL_CATEGORY) ? CONFERENCE_CALL_CATEGORY : "event-reminders";

type Conference = { id: string; closeDay: string | null; label: string; slug: string; category: string | null; published: boolean; cancelled: boolean; questions: number };

async function loadConference(eventId: string): Promise<Conference | null> {
  if (!UUID_RE.test(eventId)) return null;
  const [ev] = await db
    .select({
      id: events.id,
      slug: events.slug,
      title: events.title,
      category: events.category,
      published: events.published,
      cancelledAt: events.cancelledAt,
      formId: events.proposalsFormId,
      closeOn: events.proposalsCloseOn,
    })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!ev) return null;
  const questions = ev.formId ? (await activeQuestions(ev.formId)).length : 0;
  return { id: ev.id, closeDay: ev.closeOn, label: ev.title, slug: ev.slug, category: ev.category, published: ev.published, cancelled: ev.cancelledAt != null, questions };
}

/** The shipped system view the call is addressed to, or null when it is
 *  missing. Never "everybody" as a fallback. */
async function callView(): Promise<{ viewId: string; name: string } | null> {
  const [v] = await db
    .select({ viewId: savedViews.id, name: savedViews.name })
    .from(savedViews)
    .where(and(eq(savedViews.name, CONFERENCE_CALL_VIEW), eq(savedViews.scope, "system")))
    .limit(1);
  return v ?? null;
}

const CONFERENCE: CallDef<Conference> = {
  kind: "conference-call",
  // The same columns as the journal's table, with the event in place of the issue.
  table: eventProposalCalls as unknown as CallTable,
  parentColumn: eventProposalCalls.eventId as unknown as CallTable["issueId"],
  parentKey: "eventId",
  auditPrefix: "event",
  templates: CONFERENCE_CALL_TEMPLATES,
  offsetLabel: conferenceCallOffsetLabel,
  says: {
    unknown: "No such event.",
    noClose: "Set when proposals close before adding an email.",
    passed: "That time has already passed for this conference.",
    afterClose: "An email asking for proposals has to go out before proposals close.",
    noAudience: `There is no "${CONFERENCE_CALL_VIEW}" list to send to.`,
  },
  load: loadConference,
  gateParent: assertEventAccess,
  settings: async () => ({ sendAtTime: DEFAULT_SEND_AT_TIME, audienceKey: "", calls: DEFAULT_CONFERENCE_CALLS }),
  audience: () => callView(),
  keepsAudience: false,
  category: CATEGORY,
  // From the events mailbox, so a reply reaches the people running it.
  fromAddress: mailbox("events"),
  words: async (ev, template) => {
    const deadline = formatCallDate(new Date(`${ev.closeDay}T12:00:00Z`));
    const copy = await systemEmailCopy(conferenceCallTemplate(template).systemEmailKey as SystemEmailKey, { event: ev.label, deadline });
    return { subject: copy.subject, blocks: copyBlocks(copy, proposeUrl(ev.slug)) };
  },
  canSend: (who, ev) => roleCanEvent(who, ev.category, "write"),
  send: (scheduler, campaignId, ev) => sendConferenceCallCampaign(scheduler, campaignId, ev.id),
  hold: conferenceCallHold,
};

export type ConferenceCallRow = CallRow;

export type ConferenceCallsView = {
  /** The day the call closes, "YYYY-MM-DD", or null when it has none yet. */
  closeOn: string | null;
  /** How many a new email would reach today. */
  recipientCount: number;
  /** Whether this reader may add, change or delete one. */
  canWrite: boolean;
  calls: ConferenceCallRow[];
};

/** A conference's call emails, as its Emails tab draws them. An unsent row
 *  shows how many it would reach today; a sent one, how many it went to. */
export async function listConferenceCalls(actor: Actor, eventId: string, now: Date = new Date()): Promise<ConferenceCallsView> {
  await assertEventAccess(actor, eventId, "read");
  const ev = await loadConference(eventId);
  if (!ev) throw new ServiceError("not_found", "No such event.");
  const canWrite = await assertEventAccess(actor, eventId, "write").then(
    () => true,
    () => false,
  );
  const view = await callView();
  // One resolution of the view for the "Who" line and every unsent row.
  const reachCache = new Map<string, Promise<number | null>>();
  const reach = view ? ((await liveViewReach(view.viewId, CATEGORY, reachCache)) ?? 0) : 0;
  return { closeOn: ev.closeDay, recipientCount: reach, canWrite, calls: await listCalls(CONFERENCE, ev, now, reachCache) };
}

/** The day the call closes has been set, moved or cleared. Called from
 *  `setProposalsCloseOn`, which has already asked for write access to the
 *  event; the actor becomes the name the emails send in. */
export async function syncConferenceCalls(actor: Actor, eventId: string, previousCloseOn: string | null, now: Date = new Date()): Promise<void> {
  await syncCalls(CONFERENCE, actor, eventId, previousCloseOn !== null, now);
}

/** For a held keyed request: what a call for this conference would do. */
export async function conferenceCallsPreview(eventId: string): Promise<CallsPreview | null> {
  return callsPreview(CONFERENCE, eventId, await callView());
}

/** For a held keyed request: what moving the closing day to `closeDay` would
 *  do to each unsent email (services/agent-events-calls.ts). */
export async function conferenceCallMoves(eventId: string, closeDay: string): Promise<CallMove[]> {
  return callMovesPreview(CONFERENCE, eventId, closeDay);
}

export async function addConferenceCall(actor: Actor, eventId: string, offsetDays: number, template: string): Promise<{ id: string }> {
  return addCall(CONFERENCE, actor, eventId, offsetDays, template);
}

export async function updateConferenceCall(actor: Actor, callId: string, input: { sendAtDate?: string; template?: string }): Promise<{ ok: boolean }> {
  return updateCall(CONFERENCE, actor, callId, input);
}

export async function removeConferenceCall(actor: Actor, callId: string): Promise<{ ok: boolean }> {
  return removeCall(CONFERENCE, actor, callId);
}

export async function runConferenceCall(callId: string, sendAtMs: number, now?: Date): Promise<void> {
  return runCall(CONFERENCE, callId, sendAtMs, now);
}

export async function sweepDueConferenceCalls(now: Date = new Date()): Promise<number> {
  return sweepCalls(CONFERENCE, now);
}
