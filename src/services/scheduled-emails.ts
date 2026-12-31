import { and, asc, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { emailCampaigns, journalIssueCalls, members } from "../db/schema/index.js";
import type { Level, Who } from "../lib/capabilities.js";
import type { EmailCategory } from "../lib/email-prefs.js";
import { londonDayKey } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import {
  CALL_DATE_RE,
  HOUSEKEEPING_UTC,
  callOvertaken,
  callSendAt,
  callSendAtOn,
  callStatus,
  formatCallDate,
  isCallOffset,
  isTemplateIn,
  liveCalls,
  nextDailyRun,
  templateOf,
  type CallStatus,
  type CallTemplate,
} from "../lib/scheduled-emails.js";
import { recordAudit, recordAuditIn } from "./audit.js";
import { ServiceError, type Actor } from "./authz.js";
import { audienceRecipientsFor, liveViewReach } from "./campaigns.js";
import type { EmailBlock } from "./email-templates.js";
import { actorById, heldRoles, rolesFrom } from "./staff-roles.js";
import { nameOf } from "../lib/member-name.js";

// Emails scheduled against a date that belongs to something else: an issue's
// submissions deadline (services/journal-calls.ts), a conference's closing day
// for proposals (services/conference-calls.ts) and an event's start
// (services/event-reminders.ts).
//
// Each row is one email: an offset before its anchor, a derived send time, a
// sent stamp and a recipient count. It is sent by a delayed pg-boss job on its
// kind's queue, and the job carries the send time it was queued for, so one
// left behind by a reschedule recognises itself and does nothing.
//
// The two CALLS share everything below. Setting the closing day for the first
// time creates the default list; moving it moves what is unsent; clearing it
// removes what is unsent. Each call IS a scheduled campaign (the composer, the
// send ring and a cancellable schedule live on the campaign path), sent in the
// name of the person who caused it, through a door gated on THEIR access to the
// issue or the conference, asked again when it fires. The daily housekeeping
// job is the net under them. An event reminder sends directly instead
// (`deliverEventEmail`) and has no net: it shares the queue and nothing else.

export type ScheduledEmailKind = "journal-call" | "conference-call" | "event-reminder";

/** Queue a row's send for its moment, unless that moment has already gone. */
export async function queueSend(kind: ScheduledEmailKind, id: string, sendAt: Date): Promise<void> {
  if (sendAt.getTime() <= Date.now()) return;
  const { enqueueScheduledEmail } = await import("./jobs.js");
  await enqueueScheduledEmail(kind, id, sendAt);
}

/** The pg-boss worker body for every kind. */
export async function runScheduledEmail(kind: ScheduledEmailKind, id: string, sendAtMs: number, again: import("./jobs.js").ReminderTry = {}): Promise<void> {
  if (kind === "journal-call") return (await import("./journal-calls.js")).runJournalCall(id, sendAtMs);
  if (kind === "conference-call") return (await import("./conference-calls.js")).runConferenceCall(id, sendAtMs);
  return (await import("./event-reminders.js")).runEventReminder(id, sendAtMs, again);
}

// ── A call ───────────────────────────────────────────────────────────────────

/**
 * The columns both call tables share, which are all the engine touches.
 * `journal_issue_calls` stands for both: `event_proposal_calls` has the same
 * columns with the event in place of the issue, and no audience columns.
 */
export type CallTable = typeof journalIssueCalls;

/** An issue or a conference, as far as its calls need it. */
export type CallParent = {
  id: string;
  /** The London day the call closes, or null while it has none. */
  closeDay: string | null;
  /** How the audit trail names it. */
  label: string;
};

export type Open<P extends CallParent> = P & { closeDay: string };

export type CallSettings = { sendAtTime: string; audienceKey: string; calls: readonly { offsetDays: number; template: string }[] };

/** What makes a journal call a journal call, and a conference's a conference's. */
export type CallDef<P extends CallParent> = {
  kind: "journal-call" | "conference-call";
  table: CallTable;
  parentColumn: CallTable["issueId"];
  /** The parent's id in the insert and the audit detail. */
  parentKey: "issueId" | "eventId";
  auditPrefix: "journal" | "event";
  templates: readonly CallTemplate[];
  offsetLabel: (days: number) => string;
  /** The refusals, in the feature's own words. */
  says: { unknown: string; noClose: string; passed: string; afterClose: string; noAudience: string };
  load: (id: string) => Promise<P | null>;
  /** Asked before anything is read (the journal's section). */
  gate?: (actor: Actor, level: Level) => void;
  /** Asked of the parent a row belongs to (a conference's own event). */
  gateParent?: (actor: Actor, parentId: string, level: Level) => Promise<void>;
  settings: () => Promise<CallSettings>;
  audience: (actor: Actor, key: string) => Promise<{ viewId: string; name: string } | null>;
  /** The journal records each row's audience; a conference's is always the one view. */
  keepsAudience: boolean;
  category: EmailCategory;
  fromAddress: string;
  words: (p: Open<P>, template: string) => Promise<{ subject: string; blocks: EmailBlock[] }>;
  /** May the person who scheduled it still send it? Asked when listed and when it fires. */
  canSend: (who: Who, p: P) => boolean;
  send: (scheduler: NonNullable<Actor>, campaignId: string, p: P) => Promise<{ recipientCount: number }>;
  /** A conference's email also waits while its call is not open. */
  hold?: (p: P) => string | null;
  afterSeed?: (actor: Actor, p: Open<P>, now: Date) => Promise<void>;
};

function fields<P extends CallParent>(def: CallDef<P>) {
  const t = def.table;
  return {
    id: t.id,
    parentId: def.parentColumn,
    kind: t.kind,
    offsetDays: t.offsetDays,
    sendAt: t.sendAt,
    dateSetByHand: t.dateSetByHand,
    campaignId: t.campaignId,
    scheduledBy: t.scheduledBy,
    sentAt: t.sentAt,
    recipientCount: t.recipientCount,
    audienceViewId: def.keepsAudience ? t.audienceViewId : sql<string | null>`null`,
    audienceLabel: def.keepsAudience ? t.audienceLabel : sql<string>`''`,
  };
}

async function rowById<P extends CallParent>(def: CallDef<P>, id: string) {
  if (!UUID_RE.test(id)) return null;
  const [r] = await db.select(fields(def)).from(def.table).where(eq(def.table.id, id)).limit(1);
  return r ?? null;
}

const invalid = (message: string) => new ServiceError("invalid", message);

/** New words onto a call's campaign, only while it is still a draft, so a send
 *  under way is never rewritten beneath itself. */
async function pourWords(campaignId: string, words: { subject: string; blocks: EmailBlock[] }): Promise<void> {
  await db
    .update(emailCampaigns)
    .set(words)
    .where(and(eq(emailCampaigns.id, campaignId), eq(emailCampaigns.status, "draft")));
}

/**
 * Move the campaign's own schedule with the row, so Emails and the row agree
 * about the day.
 *
 * 🛑 NEVER ONTO A CAMPAIGN WHOSE SCHEDULE WAS CANCELLED. Cancel schedule in
 * Emails stops a call, and a later move of the closing day writing a date back
 * would quietly undo it. A cancelled one comes back only by deleting the row and
 * adding it again.
 */
async function moveCampaignSchedule(campaignId: string, sendAt: Date, words?: { subject: string; blocks: EmailBlock[] }): Promise<void> {
  await db
    .update(emailCampaigns)
    .set({ scheduledAt: sendAt, ...(words ?? {}) })
    .where(and(eq(emailCampaigns.id, campaignId), isNotNull(emailCampaigns.scheduledAt)));
}

/** Drop the row and take its campaign off the schedule. The campaign stays as
 *  a draft: it is the record of what was nearly sent. Filed against the
 *  campaign, so an API key never sends it as an ordinary draft
 *  (services/agent-wide-changes.ts `assertCampaignSend`). */
async function removeRow<P extends CallParent>(def: CallDef<P>, actor: Actor, r: { id: string; campaignId: string | null }): Promise<void> {
  const campaignId = r.campaignId;
  // One transaction: a call off its schedule always has its row, or nothing changes.
  await db.transaction(async (tx) => {
    await tx.delete(def.table).where(eq(def.table.id, r.id));
    if (!campaignId) return;
    const [camp] = await tx.update(emailCampaigns).set({ scheduledAt: null, scheduledBy: null }).where(eq(emailCampaigns.id, campaignId)).returning({ subject: emailCampaigns.subject });
    if (camp) await recordAuditIn(tx, { actor, action: "campaign.call_withdrawn", subjectLabel: camp.subject, detail: { campaignId } });
  });
}

/**
 * One call: its campaign, its row and its job.
 *
 * The campaign is a real draft with the words in it, scheduled for `sendAt` in
 * the actor's name, so Emails shows it as it shows any scheduled campaign.
 *
 * 🛑 IT IS NOT ENQUEUED ON THE CAMPAIGN QUEUE. That worker sends through
 * `sendCampaign`'s Emails gate, which a journal admin or an organiser does not
 * pass. The job is the call's own; both claim the draft by status, so two
 * queues cannot double-send.
 */
async function createCall<P extends CallParent>(
  def: CallDef<P>,
  actor: Actor,
  p: Open<P>,
  template: string,
  offsetDays: number,
  audience: { viewId: string; name: string },
  sendAtTime: string,
): Promise<string> {
  const sendAt = callSendAt(p.closeDay, offsetDays, sendAtTime);
  const words = await def.words(p, template);
  const recipients = await audienceRecipientsFor({ viewId: audience.viewId }, def.category);
  // The key that scheduled it, if one did: deleting or pausing the key stops
  // its send (`runCall`, and `cancelKeySends` when the key is deleted).
  const { requestKey } = await import("./api-keys.js");
  const byKey = actor?.viaKey?.id ?? requestKey.getStore()?.id ?? null;

  const [camp] = await db
    .insert(emailCampaigns)
    .values({
      subject: words.subject,
      blocks: words.blocks,
      category: def.category,
      segment: audience.name,
      recipientCount: recipients.length,
      audienceViewId: audience.viewId,
      fromAddress: def.fromAddress,
      status: "draft",
      scheduledAt: sendAt,
      scheduledBy: actor?.id ?? null,
      scheduledByKey: byKey,
    })
    .returning({ id: emailCampaigns.id });

  const values = {
    [def.parentKey]: p.id,
    kind: template,
    ...(def.keepsAudience ? { audienceViewId: audience.viewId, audienceLabel: audience.name } : {}),
    offsetDays,
    sendAt,
    campaignId: camp!.id,
    scheduledBy: actor?.id ?? null,
    recipientCount: recipients.length,
  } as CallTable["$inferInsert"];
  const [row] = await db.insert(def.table).values(values).returning({ id: def.table.id });

  await queueSend(def.kind, row!.id, sendAt);
  return row!.id;
}

// ── Reading ──────────────────────────────────────────────────────────────────

export type CallRow = {
  id: string;
  template: CallTemplate["id"];
  templateLabel: string;
  offsetDays: number;
  offsetLabel: string;
  sendAt: string;
  /** The London day it sends on, as a date field reads it. */
  sendAtDate: string;
  /** Somebody named the day: the row shows the DATE, and a later change to the
   *  closing day leaves it where it is. */
  dateSetByHand: boolean;
  sentAt: string | null;
  /** Sent: how many it went to. Unsent: how many it would reach today
   *  (`liveViewReach`), the figure Emails shows for its draft too. */
  recipientCount: number;
  status: CallStatus;
  /** What is holding it, when `status` is "held". */
  hold: string | null;
  /** When it will go: its own moment while that is ahead, the next morning's
   *  net once it has passed (`late`), null when it will not go at all. */
  willSendAt: string | null;
  /** Who it goes out in the name of. */
  scheduledByName: string;
  campaignId: string | null;
  /** The journal's picked audience ("view:<id>"); null for a conference. */
  audienceKey: string | null;
  audienceLabel: string;
};

/**
 * A parent's calls, as its screen draws them.
 *
 * 🛑 THE SCHEDULER'S ACCESS IS RE-ASKED HERE, not trusted from the row. It is
 * what turns a call whose scheduler has lost the issue or the conference into a
 * visible "Needs a …" rather than a row that says "Scheduled" until the day it
 * quietly does not send. The refusals are the ones `runCall` makes, asked of
 * the moment each row is next tried.
 */
export async function listCalls<P extends CallParent>(def: CallDef<P>, p: P, now: Date, reachCache: Map<string, Promise<number | null>> = new Map()): Promise<CallRow[]> {
  const t = def.table;
  const rows = await db
    .select({
      call: fields(def),
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      held: heldRoles,
      campaignScheduledAt: emailCampaigns.scheduledAt,
      campaignViewId: emailCampaigns.audienceViewId,
    })
    .from(t)
    .leftJoin(members, eq(members.id, t.scheduledBy))
    .leftJoin(emailCampaigns, eq(emailCampaigns.id, t.campaignId))
    .where(eq(def.parentColumn, p.id))
    .orderBy(asc(t.sendAt));

  const nextRun = nextDailyRun(now, HOUSEKEEPING_UTC);
  const hold = def.hold?.(p) ?? null;
  const openAtNextRun = p.closeDay != null && londonDayKey(nextRun) <= p.closeDay;
  const live = liveCalls(rows.map((x) => ({ ...x.call, campaignScheduledAt: x.campaignScheduledAt })));
  // 🛑 AN UNSENT CALL SHOWS WHO IT WOULD REACH TODAY, from its campaign's own
  // audience, which is what the send will resolve. The count stored at
  // scheduling goes stale as people join, lapse and unsubscribe; a sent row
  // keeps the number it went to.
  const reach = new Map<string, number>();
  for (const { call: r, campaignViewId } of rows) {
    if (r.sentAt || !campaignViewId) continue;
    const n = await liveViewReach(campaignViewId, def.category, reachCache);
    if (n != null) reach.set(r.id, n);
  }

  return rows.map(({ call: r, fullName, firstName, lastName, held, campaignScheduledAt }) => {
    const template = templateOf(def.templates, r.kind);
    const at = r.sendAt.getTime() > now.getTime() ? r.sendAt : nextRun;
    const status = callStatus(r, {
      now,
      schedulerCanSend: def.canSend(rolesFrom(held), p),
      hold,
      unscheduled: campaignScheduledAt == null,
      overtaken: callOvertaken(r, live, at),
      openAtNextRun,
    });
    return {
      id: r.id,
      template: template.id,
      templateLabel: template.label,
      offsetDays: r.offsetDays,
      offsetLabel: def.offsetLabel(r.offsetDays),
      sendAt: r.sendAt.toISOString(),
      sendAtDate: londonDayKey(r.sendAt),
      dateSetByHand: r.dateSetByHand,
      sentAt: r.sentAt ? r.sentAt.toISOString() : null,
      recipientCount: reach.get(r.id) ?? r.recipientCount,
      status,
      hold: status === "held" ? hold : null,
      willSendAt: status === "scheduled" || status === "late" ? at.toISOString() : null,
      scheduledByName: nameOf({ fullName, firstName, lastName }) || "—",
      campaignId: r.campaignId,
      audienceKey: r.audienceViewId ? `view:${r.audienceViewId}` : null,
      audienceLabel: r.audienceLabel,
    };
  });
}

// ── Writing ──────────────────────────────────────────────────────────────────

/**
 * The closing day has been set, moved or cleared: make the parent's emails
 * agree.
 *
 * Setting it for the FIRST time creates the default list. Moving it moves what
 * is unsent, and pours the words again (they carry the day). Clearing it
 * removes what is unsent: a call with no closing day has nothing to call for.
 *
 * 🛑 "FIRST TIME" IS THE STEP FROM NO DAY TO A DAY, ON A PARENT WITH NO CALL ROWS
 * AT ALL, SENT ONES INCLUDED. Zero rows is how somebody says "this one sends
 * none", so a later move must leave it at zero.
 *
 * The caller has already asked for write access to the parent; the actor is
 * passed because it becomes the name the emails send in.
 */
export async function syncCalls<P extends CallParent>(def: CallDef<P>, actor: Actor, parentId: string, hadClose: boolean, now: Date): Promise<void> {
  const p = await def.load(parentId);
  if (!p) return;
  const all = await db.select(fields(def)).from(def.table).where(eq(def.parentColumn, parentId));
  const unsent = all.filter((r) => !r.sentAt);

  if (!p.closeDay) {
    for (const r of unsent) await removeRow(def, actor, r);
    return;
  }
  const open: Open<P> = { ...p, closeDay: p.closeDay };
  const settings = await def.settings();

  if (hadClose || all.length > 0) {
    for (const r of unsent) if (r.campaignId) await pourWords(r.campaignId, await def.words(open, r.kind));
    for (const r of unsent) {
      // 🛑 A DAY SOMEBODY NAMED STAYS PUT, UNLESS THE CALL NOW CLOSES BEFORE IT:
      // an email inviting contributions after the call has closed is not a call,
      // so that row goes back to following the day.
      if (r.dateSetByHand && londonDayKey(r.sendAt) <= open.closeDay) continue;
      const sendAt = callSendAt(open.closeDay, r.offsetDays, settings.sendAtTime);
      if (sendAt.getTime() === r.sendAt.getTime() && !r.dateSetByHand) continue;
      await db.update(def.table).set({ sendAt, dateSetByHand: false }).where(eq(def.table.id, r.id));
      if (r.campaignId) await moveCampaignSchedule(r.campaignId, sendAt);
      await queueSend(def.kind, r.id, sendAt);
    }
    return;
  }

  if (settings.calls.length === 0) return;
  // 🛑 NO AUDIENCE, NO CALLS. Falling back to "everybody" would mail every former
  // member and non-member contact the Society holds.
  const audience = await def.audience(actor, settings.audienceKey);
  if (!audience) return;
  for (const d of seedsAhead(settings, open.closeDay, now)) await createCall(def, actor, open, d.template, d.offsetDays, audience, settings.sendAtTime);
  await def.afterSeed?.(actor, open, now);
}

/** The default calls a first closing day creates, and when each sends: only
 *  those still ahead, since a closing day set inside a lead time cannot have
 *  that email (its day has gone), so it is skipped rather than created and
 *  missed. `syncCalls` creates these and `callSeedTimes` reads them, so the
 *  two cannot part. */
function seedsAhead(settings: CallSettings, closeDay: string, now: Date) {
  return settings.calls.map((d) => ({ ...d, sendAt: callSendAt(closeDay, d.offsetDays, settings.sendAtTime) })).filter((d) => d.sendAt.getTime() > now.getTime());
}

/** When each email setting a parent's closing day to `closeDay` would CREATE
 *  would send (`syncCalls`): the defaults, only the first time, on a parent
 *  with no closing day and no call rows at all. Empty otherwise. The default
 *  audience is not asked, so a parent whose audience no longer resolves (and
 *  so gets none) still lists them: an agent's check errs towards refusing. */
export async function callSeedTimes<P extends CallParent>(def: CallDef<P>, parentId: string, closeDay: string, now: Date): Promise<Date[]> {
  const p = await def.load(parentId);
  if (!p || p.closeDay != null) return [];
  const [row] = await db.select({ id: def.table.id }).from(def.table).where(eq(def.parentColumn, parentId)).limit(1);
  if (row) return [];
  return seedsAhead(await def.settings(), closeDay, now).map((d) => d.sendAt);
}

/** What a call would do, for a held request made with an API key
 *  (services/api-key-targets.ts): the parent's name, the audience and how
 *  many it reaches now, how many unsent emails it already has, and whether
 *  setting its closing day would create the default ones (`syncCalls`: only
 *  the first time, when it has none) and how many. */
export type CallsPreview = { label: string; audience: string | null; audienceViewId: string | null; recipients: number | null; unsent: number; seeds: number };

export async function callsPreview<P extends CallParent>(def: CallDef<P>, parentId: string, audience: { viewId: string; name: string } | null): Promise<CallsPreview | null> {
  const p = await def.load(parentId);
  if (!p) return null;
  const rows = await db.select({ sentAt: def.table.sentAt }).from(def.table).where(eq(def.parentColumn, parentId));
  const { calls } = await def.settings();
  const recipients = audience ? await liveViewReach(audience.viewId, def.category) : null;
  const seeds = p.closeDay === null && rows.length === 0 ? calls.length : 0;
  return { label: p.label, audience: audience?.name ?? null, audienceViewId: audience?.viewId ?? null, recipients, unsent: rows.filter((r) => !r.sentAt).length, seeds };
}

/** One unsent email as moving the closing day to another would leave it
 *  (`syncCalls`): `to` is null when it stays on a day somebody named, still
 *  before the new closing day. */
export type CallMove = { label: string; from: Date; to: Date | null; audience: string; audienceViewId: string | null; recipients: number | null; campaignId: string | null; id: string; sendAt: string; dateSetByHand: boolean };

/** What moving a parent's closing day to `closeDay` would do to its unsent
 *  emails, for a held request made with an API key: each one's day before and
 *  after, its audience and how many it reaches now. The same rule `syncCalls`
 *  applies, read without changing anything. */
export async function callMovesPreview<P extends CallParent>(def: CallDef<P>, parentId: string, closeDay: string): Promise<CallMove[]> {
  const rows = await db.select(fields(def)).from(def.table).where(eq(def.parentColumn, parentId)).orderBy(asc(def.table.sendAt));
  const { sendAtTime } = await def.settings();
  const out: CallMove[] = [];
  for (const r of rows.filter((x) => !x.sentAt)) {
    const stays = r.dateSetByHand && londonDayKey(r.sendAt) <= closeDay;
    const [campaign] = r.campaignId ? await db.select({ viewId: emailCampaigns.audienceViewId }).from(emailCampaigns).where(eq(emailCampaigns.id, r.campaignId)).limit(1) : [];
    const viewId = campaign?.viewId ?? r.audienceViewId;
    out.push({
      id: r.id,
      label: `${templateOf(def.templates, r.kind).label}, ${def.offsetLabel(r.offsetDays)}`,
      from: r.sendAt,
      to: stays ? null : callSendAt(closeDay, r.offsetDays, sendAtTime),
      audience: r.audienceLabel,
      audienceViewId: viewId ?? null,
      recipients: viewId ? await liveViewReach(viewId, def.category) : null,
      campaignId: r.campaignId,
      sendAt: r.sendAt.toISOString(),
      dateSetByHand: r.dateSetByHand,
    });
  }
  return out;
}

/** Add one more email to a parent's call: the screen's "Add". */
export async function addCall<P extends CallParent>(def: CallDef<P>, actor: Actor, parentId: string, offsetDays: number, template: string, audienceKey = ""): Promise<{ id: string }> {
  def.gate?.(actor, "write");
  await def.gateParent?.(actor, parentId, "write");
  if (!isCallOffset(offsetDays)) throw invalid("Pick one of the offered times.");
  if (!isTemplateIn(def.templates, template)) throw invalid("Pick one of the offered emails.");
  const p = await def.load(parentId);
  if (!p) throw new ServiceError("not_found", def.says.unknown);
  if (!p.closeDay) throw invalid(def.says.noClose);
  const open: Open<P> = { ...p, closeDay: p.closeDay };
  const { sendAtTime } = await def.settings();
  if (callSendAt(open.closeDay, offsetDays, sendAtTime).getTime() <= Date.now()) throw invalid(def.says.passed);
  const audience = await def.audience(actor, audienceKey);
  if (!audience) throw invalid(def.says.noAudience);
  const id = await createCall(def, actor, open, template, offsetDays, audience, sendAtTime);
  await recordAudit({
    actor,
    action: `${def.auditPrefix}.call_scheduled`,
    subjectLabel: `${p.label} · ${templateOf(def.templates, template).label}, ${def.offsetLabel(offsetDays)}`,
    detail: { [def.parentKey]: parentId, offsetDays, template },
  });
  return { id };
}

/**
 * Change a scheduled email: which one it sends, and which DAY.
 *
 * 🛑 THE EDITOR SETS A DATE, AND THE OFFSET IS ONLY HOW THE DEFAULT WAS MADE. A
 * date that is still the computed one leaves the row FOLLOWING the closing day;
 * any other date pins it. So somebody who opens Edit, changes the email and
 * saves has not asked for the date to stop tracking. A SENT email is refused:
 * it is the record that something went out.
 */
export async function updateCall<P extends CallParent>(def: CallDef<P>, actor: Actor, callId: string, input: { sendAtDate?: string; template?: string }): Promise<{ ok: boolean }> {
  def.gate?.(actor, "write");
  const r = await rowById(def, callId);
  if (!r) return { ok: false };
  await def.gateParent?.(actor, r.parentId, "write");
  if (r.sentAt) return { ok: false };
  const p = await def.load(r.parentId);
  if (!p?.closeDay) return { ok: false };
  const open: Open<P> = { ...p, closeDay: p.closeDay };

  const template = input.template ?? r.kind;
  if (!isTemplateIn(def.templates, template)) throw invalid("Pick one of the offered emails.");
  const { sendAtTime } = await def.settings();

  const computed = callSendAt(open.closeDay, r.offsetDays, sendAtTime);
  let sendAt = r.dateSetByHand ? r.sendAt : computed;
  let dateSetByHand = r.dateSetByHand;
  if (input.sendAtDate !== undefined) {
    if (!CALL_DATE_RE.test(input.sendAtDate)) throw invalid("Give the date as a day on the calendar.");
    const picked = callSendAtOn(input.sendAtDate, sendAtTime);
    if (Number.isNaN(picked.getTime())) throw invalid("Give the date as a day on the calendar.");
    if (londonDayKey(picked) > open.closeDay) throw invalid(def.says.afterClose);
    sendAt = picked;
    dateSetByHand = picked.getTime() !== computed.getTime();
  }
  if (sendAt.getTime() <= Date.now()) throw invalid(def.says.passed);

  await db.update(def.table).set({ kind: template, sendAt, dateSetByHand }).where(eq(def.table.id, callId));
  // The words follow the template, so changing which email this is rewrites the
  // campaign rather than leaving the last choice's copy under a new label.
  if (r.campaignId) await moveCampaignSchedule(r.campaignId, sendAt, template !== r.kind ? await def.words(open, template) : undefined);
  await queueSend(def.kind, callId, sendAt);
  await recordAudit({
    actor,
    action: `${def.auditPrefix}.call_rescheduled`,
    subjectLabel: `${p.label} · ${templateOf(def.templates, template).label}, ${formatCallDate(sendAt)}`,
    detail: { [def.parentKey]: r.parentId, from: r.sendAt.toISOString(), to: sendAt.toISOString(), dateSetByHand },
  });
  return { ok: true };
}

/** Delete a scheduled email; the audit trail is the record. A SENT one is
 *  refused: it is the record that an email went out. */
export async function removeCall<P extends CallParent>(def: CallDef<P>, actor: Actor, callId: string): Promise<{ ok: boolean }> {
  def.gate?.(actor, "write");
  const r = await rowById(def, callId);
  if (!r) return { ok: false };
  await def.gateParent?.(actor, r.parentId, "write");
  if (r.sentAt) return { ok: false };
  await removeRow(def, actor, r);
  const p = await def.load(r.parentId);
  await recordAudit({
    actor,
    action: `${def.auditPrefix}.call_removed`,
    subjectLabel: `${p ? `${p.label} · ` : ""}${templateOf(def.templates, r.kind).label}, ${def.offsetLabel(r.offsetDays)}`,
    detail: { [def.parentKey]: r.parentId, sendAt: r.sendAt.toISOString() },
  });
  return { ok: true };
}

// ── Sending ──────────────────────────────────────────────────────────────────

/**
 * The pg-boss worker body: send one call if it is still due.
 *
 * 🛑 EVERY REFUSAL IS VISIBLE AND NONE IS STAMPED. A refusal logs and leaves the
 * row unsent, and `listCalls` derives the same state from the same facts, so
 * the screen never claims a send that is not going to happen:
 *  · a schedule cancelled in Emails ("Cancelled");
 *  · a later email of the same call already due (`callOvertaken`, "Skipped"),
 *    so the net never sends a call and its reminder on one morning;
 *  · the scheduler can no longer send it ("Needs a …"): the send has no
 *    authority behind it;
 *  · a conference's call not open ("On hold"); the net sends it once it opens.
 */
export async function runCall<P extends CallParent>(def: CallDef<P>, callId: string, sendAtMs: number, now: Date = new Date()): Promise<void> {
  const r = await rowById(def, callId);
  if (!r || r.sentAt) return; // gone or already sent
  if (r.sendAt.getTime() !== sendAtMs) return; // rescheduled: this job is stale
  if (!r.campaignId || !r.scheduledBy) return; // nothing to send, or nobody to send as
  const refuse = (why: string) => console.error(`[${def.kind}] NOT SENDING ${callId}: ${why}. Nothing was sent or stamped.`);

  const [camp] = await db.select({ scheduledAt: emailCampaigns.scheduledAt, byKey: emailCampaigns.scheduledByKey, subject: emailCampaigns.subject }).from(emailCampaigns).where(eq(emailCampaigns.id, r.campaignId)).limit(1);
  if (!camp?.scheduledAt) return refuse("its schedule was cancelled in Emails");
  // 🛑 A CALL A KEY SCHEDULED GOES ONLY WHILE THE KEY STANDS: deleted, paused
  // (or every key paused), expired, or without its area (Events or Journal) at
  // Edit, it is not sent. As a key's campaign is at its time, it comes off the
  // schedule, filed, for a person to schedule again in Emails.
  if (camp.byKey) {
    const { keyStopsSend, takeOffSchedule } = await import("./campaigns-schedule.js");
    const stop = await keyStopsSend(camp.byKey, def.kind === "journal-call" ? "journal" : "events");
    if (stop) {
      const { apiKeys } = await import("../db/schema/index.js");
      const [k] = await db.select({ name: apiKeys.name }).from(apiKeys).where(eq(apiKeys.id, camp.byKey)).limit(1);
      await takeOffSchedule(db, { id: r.campaignId, subject: camp.subject }, k?.name ?? null, stop, camp.scheduledAt);
      return refuse(`the key that scheduled it is ${stop}`);
    }
  }
  const t = def.table;
  const siblings = await db
    .select({ id: t.id, sendAt: t.sendAt, sentAt: t.sentAt, campaignScheduledAt: emailCampaigns.scheduledAt })
    .from(t)
    .leftJoin(emailCampaigns, eq(emailCampaigns.id, t.campaignId))
    .where(eq(def.parentColumn, r.parentId));
  if (callOvertaken(r, liveCalls(siblings), now)) return refuse("a later email of the same call is already due");

  const scheduler = await actorById(r.scheduledBy);
  if (!scheduler) return;
  const p = await def.load(r.parentId);
  if (!p?.closeDay) return; // no closing day: the sync removes the row
  if (!def.canSend(scheduler, p)) return refuse("🛑 the person who scheduled it can no longer send it, so the send has no authority behind it");
  const hold = def.hold?.(p) ?? (londonDayKey(now) > p.closeDay ? "closed" : null);
  if (hold) return refuse(`the call is not open (${hold})`);

  try {
    // The words, poured again now from the template and the parent as they
    // stand, so a reworded template, a renamed conference or a moved day all
    // reach the send. That is also why the composer shows a call read-only.
    await pourWords(r.campaignId, await def.words({ ...p, closeDay: p.closeDay }, r.kind));
    const sent = await def.send(scheduler, r.campaignId, p);
    await db.update(t).set({ sentAt: new Date(), recipientCount: sent.recipientCount }).where(eq(t.id, callId));
  } catch (err) {
    // Not stamped: an unsent call stays unsent and visible.
    console.error(`[${def.kind}] send failed for`, callId, err);
  }
}

/**
 * The net under the per-call jobs, run by the daily housekeeping job: re-runs
 * any unsent call whose moment has passed (a job lost, or a conference's call
 * that has since opened). It cannot double-send: `runCall` refuses a stamped
 * row, and the campaign claims itself by status.
 */
export async function sweepCalls<P extends CallParent>(def: CallDef<P>, now: Date): Promise<number> {
  const t = def.table;
  const due = await db
    .select({ id: t.id, sendAt: t.sendAt })
    .from(t)
    .where(and(isNull(t.sentAt), lte(t.sendAt, now)));
  for (const r of due) await runCall(def, r.id, r.sendAt.getTime(), now);
  return due.length;
}
