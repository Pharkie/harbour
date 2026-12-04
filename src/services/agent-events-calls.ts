import { asc, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { emailCampaigns, eventProposalCalls, events } from "../db/schema/index.js";
import { CONFERENCE_CALL_TEMPLATES } from "../lib/conference-calls.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";
import { fullDate, londonDayKey } from "../lib/format.js";
import { CALL_ACTIONS, type CallAction } from "../lib/mcp-tools/events.js";
import { UUID_RE } from "../lib/ids.js";
import { CALL_DATE_RE, callSendAt, callSendAtOn, DEFAULT_SEND_AT_TIME, isCallOffset, isTemplateIn } from "../lib/scheduled-emails.js";
import { eventInHarbour } from "./agent-events-changes.js";
import { ServiceError, type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";

// A CONFERENCE'S CALL FOR PROPOSALS THROUGH A KEY (phase 3b, `conference_calls`):
// the day the call closes, which is what opens it and what its emails are
// timed from, and the call's scheduled emails, one by one. Each through the
// service the event's Proposals and Emails tabs call (`setProposalsCloseOn`,
// `addConferenceCall`, `updateConferenceCall`, `removeConferenceCall`), whose
// gate is Events at Edit on this event (a Conference organiser's conferences).
//
// They work as an issue's calls for contributions do (services/scheduled-
// emails.ts): sent to the members who get Events emails, in Harbour's own
// wording, so a key writes no word of them. What the owner reads is when each
// goes, which email it is and how many it reaches now, never who (the
// organiser sees a count, never a list).
//
// 🛑 A CALL MOVED INTO THE PAST WOULD GO AT THE NEXT DAILY RUN, not on the day
// the card names, so that move is refused, as `set_submissions_close` refuses
// it for an issue: done in Harbour, signed in.

type Conference = {
  id: string;
  title: string;
  startsAt: Date;
  category: string | null;
  published: boolean;
  cancelledAt: Date | null;
  formId: string | null;
  closeOn: string | null;
  questions: number;
};

async function conferenceRow(eventId: string): Promise<Conference | null> {
  if (!UUID_RE.test(eventId)) return null;
  const [ev] = await db
    .select({ id: events.id, title: events.title, startsAt: events.startsAt, category: events.category, published: events.published, cancelledAt: events.cancelledAt, formId: events.proposalsFormId, closeOn: events.proposalsCloseOn })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!ev) return null;
  const { activeQuestions } = await import("./forms.js");
  const questions = ev.formId ? (await activeQuestions(ev.formId)).length : 0;
  return { ...ev, questions };
}

/** The event takes proposals, as the event's page draws its call: a
 *  conference, or an event with a proposal form. */
const takesProposals = (ev: Conference): boolean => ev.category === CONFERENCE_CATEGORY || ev.formId !== null;

const callsRows = (eventId: string) =>
  db
    .select({ id: eventProposalCalls.id, kind: eventProposalCalls.kind, offsetDays: eventProposalCalls.offsetDays, sendAt: eventProposalCalls.sendAt, dateSetByHand: eventProposalCalls.dateSetByHand, sentAt: eventProposalCalls.sentAt, campaignId: eventProposalCalls.campaignId, scheduled: emailCampaigns.scheduledAt })
    .from(eventProposalCalls)
    .leftJoin(emailCampaigns, eq(emailCampaigns.id, eventProposalCalls.campaignId))
    .where(eq(eventProposalCalls.eventId, eventId))
    .orderBy(asc(eventProposalCalls.sendAt));
type CallRowOf = Awaited<ReturnType<typeof callsRows>>[number];

const actionOf = (body: Record<string, unknown>): CallAction | null => ((CALL_ACTIONS as readonly unknown[]).includes(body.action) ? (body.action as CallAction) : null);
const closeOnOf = (body: Record<string, unknown>): string | null | undefined => (body.close_on === null ? null : typeof body.close_on === "string" ? body.close_on : undefined);
const isDay = (v: string): boolean => CALL_DATE_RE.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const tabOf = (id: string, tab: "emails" | "proposals") => `${eventInHarbour(id)}?tab=${tab}`;

export type CallPlan =
  | { action: "set_close_day"; eventId: string; closeOn: string | null }
  | { action: "add"; eventId: string; offsetDays: number; template: string }
  | { action: "change"; eventId: string; callId: string; sendOn?: string; template?: string }
  | { action: "remove"; eventId: string; callId: string };

/**
 * May `actor` change this event's call as asked? The tabs' gate (Events at
 * Edit on this event), an event that takes proposals and is not cancelled,
 * then every rule the service would refuse on, asked here so the owner is
 * never asked about a change that would fail; and no email moved to a moment
 * already gone.
 */
export async function assertCallChange(actor: Actor, eventId: string, body: Record<string, unknown>, now: Date = new Date()): Promise<CallPlan> {
  await assertEventAccess(actor, eventId, "write");
  const ev = await conferenceRow(eventId);
  if (!ev) throw new ServiceError("not_found", "No such event.");
  if (!takesProposals(ev)) throw new ServiceError("invalid", "This event takes no proposals: only a conference, or an event with a proposal form, has a call.");
  if (ev.cancelledAt) throw new ServiceError("invalid", "This event is cancelled.");
  const action = actionOf(body);
  if (!action) throw new ServiceError("invalid", `Say the action: ${CALL_ACTIONS.join(", ")}.`);
  const where = (tab: "emails" | "proposals") => `change it in Harbour: ${tabOf(eventId, tab)}`;

  if (action === "set_close_day") {
    const closeOn = closeOnOf(body);
    if (closeOn === undefined || (closeOn !== null && !isDay(closeOn))) throw new ServiceError("invalid", "Give close_on as YYYY-MM-DD, or null to clear it.");
    if (closeOn === ev.closeOn) throw new ServiceError("invalid", closeOn ? "Proposals already close on that day." : "The call has no closing day already.");
    if (closeOn !== null) {
      const { conferenceCallMoves } = await import("./conference-calls.js");
      const late = (await conferenceCallMoves(eventId, closeOn)).find((m) => m.to !== null && m.to.getTime() <= now.getTime());
      if (late) throw new ServiceError("invalid", `That would move ${callNameOfLabel(late.label)} to ${fullDate(late.to!)}, which has passed. Choose a later day, or ${where("proposals")}`);
    }
    return { action, eventId, closeOn };
  }

  if (action === "add") {
    const offsetDays = Number(body.offset_days);
    const template = typeof body.template === "string" ? body.template : "call";
    if (!isCallOffset(offsetDays)) throw new ServiceError("invalid", "Give offset_days as one of the offered times: 168, 112, 84, 56, 42, 28, 21, 14 or 7.");
    if (!isTemplateIn(CONFERENCE_CALL_TEMPLATES, template)) throw new ServiceError("invalid", 'Give template as "call" or "reminder".');
    if (!ev.closeOn) throw new ServiceError("invalid", "Set the day proposals close first (set_close_day).");
    if (callSendAt(ev.closeOn, offsetDays, DEFAULT_SEND_AT_TIME).getTime() <= now.getTime()) throw new ServiceError("invalid", "That time has already passed for this conference.");
    const { conferenceCallsPreview } = await import("./conference-calls.js");
    if (!(await conferenceCallsPreview(eventId))?.audience) throw new ServiceError("invalid", "There is no list for the call to go to.");
    return { action, eventId, offsetDays, template };
  }

  const callId = typeof body.call_id === "string" ? body.call_id : "";
  const row = (await callsRows(eventId)).find((r) => r.id === callId);
  if (!row) throw new ServiceError("not_found", "No such email on this event's call: get_event's calls_for_proposals section gives their ids.");
  if (row.sentAt) throw new ServiceError("invalid", "That email has been sent: it is the record that it went out.");
  if (action === "remove") return { action, eventId, callId };

  const sendOn = typeof body.send_on === "string" ? body.send_on : undefined;
  const template = typeof body.template === "string" ? body.template : undefined;
  if (sendOn === undefined && template === undefined) throw new ServiceError("invalid", "Give send_on, template or both.");
  if (template !== undefined && !isTemplateIn(CONFERENCE_CALL_TEMPLATES, template)) throw new ServiceError("invalid", 'Give template as "call" or "reminder".');
  if (!ev.closeOn) throw new ServiceError("invalid", "The call has no closing day.");
  const at = sendAtAfter(row, ev.closeOn, sendOn);
  if (!at) throw new ServiceError("invalid", "Give send_on as YYYY-MM-DD.");
  if (londonDayKey(at) > ev.closeOn) throw new ServiceError("invalid", "An email asking for proposals has to go out before proposals close.");
  if (at.getTime() <= now.getTime()) throw new ServiceError("invalid", "That time has already passed for this conference.");
  if (sendOn !== undefined && at.getTime() === row.sendAt.getTime() && (template === undefined || template === row.kind)) throw new ServiceError("invalid", "That email goes then already.");
  if (sendOn === undefined && template === row.kind) throw new ServiceError("invalid", "That email is that one already.");
  return { action, eventId, callId, ...(sendOn !== undefined ? { sendOn } : {}), ...(template !== undefined ? { template } : {}) };
}

/** "“Call for proposals”, 12 weeks before proposals close", from the label
 *  `callMovesPreview` makes ("Call for proposals, 12 weeks before …"). */
const callNameOfLabel = (label: string): string => {
  const cut = label.indexOf(", ");
  return cut > 0 ? `“${label.slice(0, cut)}”${label.slice(cut)}` : `“${label}”`;
};

/** When an unsent email would go once changed: the day named, or the day it
 *  goes now (a day set by hand stays; one that follows the closing day is
 *  recomputed), as `updateCall` decides. Null for a day that is no day. */
function sendAtAfter(row: CallRowOf, closeOn: string, sendOn: string | undefined): Date | null {
  if (sendOn === undefined) return row.dateSetByHand ? row.sendAt : callSendAt(closeOn, row.offsetDays, DEFAULT_SEND_AT_TIME);
  if (!isDay(sendOn)) return null;
  const picked = callSendAtOn(sendOn, DEFAULT_SEND_AT_TIME);
  return Number.isNaN(picked.getTime()) ? null : picked;
}

/** Make the change, as the owner allowed: the tabs' own services, each
 *  audited by the service via the key; the closing day, which the tab leaves
 *  off the trail, filed "Changed when a call for proposals closes". */
export async function changeCallForKey(actor: Actor, eventId: string, body: Record<string, unknown>): Promise<{ event_id: string; action: CallAction; call_id: string | null; close_on?: string | null }> {
  const plan = await assertCallChange(actor, eventId, body);
  const svc = await import("./conference-calls.js");
  if (plan.action === "set_close_day") {
    const ev = await conferenceRow(eventId);
    const { setProposalsCloseOn } = await import("./event-proposals.js");
    const done = await setProposalsCloseOn(actor, eventId, plan.closeOn);
    const { recordAudit } = await import("./audit.js");
    await recordAudit({ actor, action: "event.proposals_close_changed", subjectLabel: ev?.title ?? null, detail: { eventId, from: ev?.closeOn ?? null, to: done.closeOn } });
    return { event_id: eventId, action: plan.action, call_id: null, close_on: done.closeOn };
  }
  if (plan.action === "add") {
    const made = await svc.addConferenceCall(actor, eventId, plan.offsetDays, plan.template);
    return { event_id: eventId, action: plan.action, call_id: made.id };
  }
  const done =
    plan.action === "remove"
      ? await svc.removeConferenceCall(actor, plan.callId)
      : await svc.updateConferenceCall(actor, plan.callId, { ...(plan.sendOn !== undefined ? { sendAtDate: plan.sendOn } : {}), ...(plan.template !== undefined ? { template: plan.template } : {}) });
  if (!done.ok) throw new ServiceError("not_found", "That email could not be changed: it may have been sent.");
  return { event_id: eventId, action: plan.action, call_id: plan.callId };
}

/** The call's emails, as the event's Emails tab lists them, for get_event:
 *  when each goes, which it is, its state and how many it reaches. */
export async function callsForKey(actor: Actor, eventId: string): Promise<{ close_on: string | null; reaches_now: number; emails: Record<string, unknown>[] } | null> {
  await assertEventAccess(actor, eventId, "read");
  const ev = await conferenceRow(eventId);
  if (!ev || !takesProposals(ev)) return null;
  const { listConferenceCalls } = await import("./conference-calls.js");
  const view = await listConferenceCalls(actor, eventId);
  return {
    close_on: view.closeOn,
    reaches_now: view.recipientCount,
    emails: view.calls.map((c) => ({ id: c.id, email: c.templateLabel, template: c.template, when: c.offsetLabel, sends_on: c.sendAtDate, day_set_by_hand: c.dateSetByHand, status: c.status, held_by: c.hold, sent_at: c.sentAt, recipients: c.recipientCount })),
  };
}
