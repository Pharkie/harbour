import { and, asc, count, eq, gte, inArray, isNotNull, isNull, lte, not, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import {
  eventFeedback,
  eventFeedbackRespondents,
  eventFeedbackResponses,
  eventFeedbackSessionAnswers,
  eventTickets,
  events,
  formAnswers,
  formQuestions,
  forms,
  formSubmissions,
  members,
} from "../db/schema/index.js";
import { holdsRole } from "../lib/capabilities.js";
import { toCsv } from "../lib/csv.js";
import { baseUrl } from "../lib/env.js";
import {
  ANONYMITY_LABELS,
  anonymityOptions,
  DEFAULT_FEEDBACK_QUESTIONS,
  FEEDBACK_CATCH_UP_DAYS,
  FEEDBACK_DEFAULTS,
  FEEDBACK_REMINDER_DAYS_BEFORE,
  feedbackCloseDay,
  isAnonymity,
  isFeedbackClosed,
  isFeedbackOpenDays,
  isFeedbackSendDays,
  normaliseSessions,
  resolveAnonymity,
  sessionPrefix,
  showsName,
  summarise,
  type Anonymity,
  type FeedbackAdmin,
  type FeedbackEmailStatus,
  type FeedbackResponse,
  type FeedbackPost,
  type FeedbackResults,
  type FeedbackSession,
  type SessionResults,
} from "../lib/event-feedback.js";
import { dayMonthKey, eventDays, eventDaysInWords, londonDayKey, shiftDayKey, weekdayDayMonthKey } from "../lib/format.js";
import { answerText, normaliseQuestion, type AnswerSnapshot, type FormQuestion } from "../lib/forms.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import { recordAudit } from "./audit.js";
import { assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";
import { isEmailConfigured } from "./email.js";
import { deliverEventEmail, eventNotices } from "./event-reminders.js";
import { activeQuestions, readSubmissions, saveSubmission, type Tx } from "./forms.js";
import { resolveSystemEmail } from "./system-emails.js";
import { feedbackReportFilename, feedbackReportPdf, type FeedbackReportContent } from "./event-feedback-report.js";
import { eventOrganiserRecipients } from "./event-organisers.js";
import { roleHolderRecipients } from "./staff-roles.js";
import { feedbackLinkToken, verifyFeedbackLink } from "./unsubscribe.js";

// FEEDBACK ON AN EVENT (lib/event-feedback.ts holds the vocabulary and the
// arithmetic). The questions are an ordinary form, made from the default
// template the first time anybody needs it: the organiser opening the
// Feedback tab, the email going, or a person opening their link.
//
// 🛑 WHO MAY ANSWER: somebody who booked a place (not cancelled) and was not
// marked absent, ONCE. They reach the form by the signed link in their email,
// or signed in. Nothing else opens it.
//
// 🛑 WHAT IS STORED IS WHAT THE FORM PROMISED (the three settings in
// lib/event-feedback.ts):
//  - named and hidden keep the person on the response row; the organisers see
//    the name only on a named one, and a superadmin may look up the writer of a
//    hidden one (`findFeedbackWriter`, on the audit trail);
//  - fully anonymous keeps NO person: the response row has none (a check
//    constraint holds it), the submission and its answers keep only the day,
//    and the "has answered" row that enforces once-each has no time and no
//    link to what was written.
//
// The email goes from the daily job (`runFeedbackEmails`) on the day the
// organiser chose, through the same paced sender as the event reminders.
//
// 🛑 IT CLOSES. The feedback takes answers through the London day `openDays`
// after the email went (or, with the email off or missed, would have gone),
// and the email and the form both name that day. Once it has passed, the link
// and the signed-in form say it has closed and a post is refused. The same
// daily job sends the ONE reminder two days before, to those who have not
// answered, and the day after, the organisers' report (event-feedback-report.ts).

const BASE_URL = baseUrl();

type SettingsRow = typeof eventFeedback.$inferSelect;
export type FeedbackSettings = {
  anonymity: Anonymity;
  letChoose: boolean;
  emailEnabled: boolean;
  sendAfterDays: number;
  sentAt: Date | null;
  recipientCount: number;
  formId: string | null;
  sessions: FeedbackSession[];
  openDays: number;
  reminderSentAt: Date | null;
  reportSentAt: Date | null;
};

const settingsOf = (r: SettingsRow | undefined): FeedbackSettings =>
  r
    ? {
        anonymity: r.anonymity,
        letChoose: r.letChoose,
        emailEnabled: r.emailEnabled,
        sendAfterDays: r.sendAfterDays,
        sentAt: r.sentAt,
        recipientCount: r.recipientCount,
        formId: r.formId,
        sessions: r.sessions ?? [],
        openDays: r.openDays,
        reminderSentAt: r.reminderSentAt,
        reportSentAt: r.reportSentAt,
      }
    : { ...FEEDBACK_DEFAULTS, sentAt: null, recipientCount: 0, formId: null, sessions: [], reminderSentAt: null, reportSentAt: null };

async function loadSettings(eventId: string, tx: Tx | typeof db = db): Promise<FeedbackSettings> {
  const [r] = await tx.select().from(eventFeedback).where(eq(eventFeedback.eventId, eventId)).limit(1);
  return settingsOf(r);
}

/** The London day the email goes: `days` after the day the event ends. */
export function feedbackSendDay(ev: { startsAt: Date; endsAt: Date | null }, days: number): string {
  return shiftDayKey(londonDayKey(ev.endsAt ?? ev.startsAt), days);
}

/** The London day an event's feedback email would go, were it at these
 *  times: null when it went already, is off, or that day is past the daily
 *  run's catch-up, so it never goes (services/agent-soon-email.ts). */
export async function pendingFeedbackDay(eventId: string, ev: { startsAt: Date; endsAt: Date | null }, now: Date = new Date()): Promise<string | null> {
  const s = await loadSettings(eventId);
  if (s.sentAt || !s.emailEnabled) return null;
  const day = feedbackSendDay(ev, s.sendAfterDays);
  return day < shiftDayKey(londonDayKey(now), -FEEDBACK_CATCH_UP_DAYS) ? null : day;
}

const endOf = (ev: { startsAt: Date; endsAt: Date | null }): Date => ev.endsAt ?? ev.startsAt;

/** The last London day the feedback takes answers: `openDays` after the day
 *  its email went, or the day it would have gone. */
export function closeDayOf(ev: { startsAt: Date; endsAt: Date | null }, s: Pick<FeedbackSettings, "sentAt" | "sendAfterDays" | "openDays">): string {
  return feedbackCloseDay(s.sentAt ? londonDayKey(s.sentAt) : feedbackSendDay(ev, s.sendAfterDays), s.openDays);
}

type EventBits = { id: string; slug: string; title: string; startsAt: Date; endsAt: Date | null; published: boolean; cancelledAt: Date | null };

async function eventBits(eventId: string): Promise<EventBits | null> {
  if (!UUID_RE.test(eventId)) return null;
  const [ev] = await db
    .select({ id: events.id, slug: events.slug, title: events.title, startsAt: events.startsAt, endsAt: events.endsAt, published: events.published, cancelledAt: events.cancelledAt })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  return ev ?? null;
}

// ── The form ─────────────────────────────────────────────────────────────────

/**
 * The event's feedback form, made from the default questions if it has none
 * yet. No actor: every caller has already decided this event needs one (its
 * staff opening the tab, the email going, an attendee following a link).
 */
export async function ensureFeedbackFormFor(eventId: string): Promise<string> {
  return db.transaction(async (tx) => {
    const [ev] = await tx.select({ title: events.title }).from(events).where(eq(events.id, eventId)).for("update").limit(1);
    if (!ev) throw new ServiceError("not_found", "No such event.");
    await tx.insert(eventFeedback).values({ eventId }).onConflictDoNothing();
    const [row] = await tx.select({ formId: eventFeedback.formId }).from(eventFeedback).where(eq(eventFeedback.eventId, eventId)).limit(1);
    if (row?.formId) return row.formId;
    const [f] = await tx
      .insert(forms)
      .values({ title: `Feedback: ${ev.title}`, section: "events" })
      .returning({ id: forms.id });
    const questions = DEFAULT_FEEDBACK_QUESTIONS.map((q, i) => {
      const n = normaliseQuestion(q);
      if (!n.ok) throw new Error(`default feedback question: ${n.error}`);
      return { formId: f!.id, ...n.value, position: i };
    });
    await tx.insert(formQuestions).values(questions);
    await tx.update(eventFeedback).set({ formId: f!.id, updatedAt: new Date() }).where(eq(eventFeedback.eventId, eventId));
    return f!.id;
  });
}

/** The Feedback tab's "Edit the feedback form": the form's id, made if need be. */
export async function ensureFeedbackForm(actor: Actor, eventId: string): Promise<{ formId: string }> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "write");
  return { formId: await ensureFeedbackFormFor(eventId) };
}

/** The questions a feedback form asks today, for reading a post. Empty when the
 *  event has no form yet (a post before one exists stores nothing). */
export async function feedbackQuestionsOf(eventId: string): Promise<FormQuestion[]> {
  return (await feedbackShapeOf(eventId)).questions;
}

/** The questions and the sessions, for reading a post. */
export async function feedbackShapeOf(eventId: string): Promise<{ questions: FormQuestion[]; sessions: FeedbackSession[] }> {
  if (!UUID_RE.test(eventId)) return { questions: [], sessions: [] };
  const s = await loadSettings(eventId);
  return { questions: s.formId ? await activeQuestions(s.formId) : [], sessions: s.sessions };
}

// ── Who may answer ───────────────────────────────────────────────────────────

/** Booked (not cancelled), and not marked absent. Attendance is a stored
 *  default (true once the event passes), so "not marked absent" is a place
 *  whose attendance was never decided or was decided as attended. For an online
 *  event with Harbour's Zoom meeting, Zoom's record decides (lib/event-attendance.ts
 *  `zoomRecordDecides`): only a place Zoom saw, or staff ticked, is present. */
const presentPlace = and(
  isNull(eventTickets.cancelledAt),
  sql`(case when exists (select 1 from events ev where ev.id = ${eventTickets.eventId} and ev.format = 'online' and ev.online_platform = 'zoom' and ev.zoom_meeting_id is not null and ev.zoom_report_read_at is not null)
    then ${eventTickets.attended} = true
    else not (${eventTickets.attendedAt} is not null and ${eventTickets.attended} = false) end)`,
);

async function isBooker(eventId: string, memberId: string): Promise<boolean> {
  const [r] = await db
    .select({ id: eventTickets.id })
    .from(eventTickets)
    .where(and(eq(eventTickets.eventId, eventId), eq(eventTickets.memberId, memberId), presentPlace))
    .limit(1);
  return !!r;
}

async function hasAnswered(eventId: string, memberId: string): Promise<boolean> {
  const [r] = await db
    .select({ m: eventFeedbackRespondents.memberId })
    .from(eventFeedbackRespondents)
    .where(and(eq(eventFeedbackRespondents.eventId, eventId), eq(eventFeedbackRespondents.memberId, memberId)))
    .limit(1);
  return !!r;
}

/** The people the email goes to: everyone in a present place with a live
 *  record and an address, who has not answered already. One each. */
export async function feedbackRecipients(eventId: string): Promise<{ id: string; email: string; firstName: string }[]> {
  const rows = await db
    .selectDistinctOn([members.id], { id: members.id, email: members.email, firstName: members.firstName })
    .from(eventTickets)
    .innerJoin(members, and(eq(members.id, eventTickets.memberId), isNull(members.deletedAt)))
    .where(and(eq(eventTickets.eventId, eventId), presentPlace))
    .orderBy(members.id);
  const answered = new Set(
    (await db.select({ m: eventFeedbackRespondents.memberId }).from(eventFeedbackRespondents).where(eq(eventFeedbackRespondents.eventId, eventId))).map((r) => r.m),
  );
  return rows.filter((r) => r.email && !answered.has(r.id)).map((r) => ({ id: r.id, email: r.email!, firstName: r.firstName ?? "" }));
}

async function eligibleCount(eventId: string): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`count(distinct ${eventTickets.memberId})` })
    .from(eventTickets)
    .where(and(eq(eventTickets.eventId, eventId), isNotNull(eventTickets.memberId), presentPlace));
  return Number(r?.n ?? 0);
}

/** A person's own link to the form, as the email carries it. */
export const feedbackLink = (slug: string, eventId: string, memberId: string): string =>
  `/events/${slug}/feedback?m=${memberId}&t=${feedbackLinkToken(memberId, eventId)}`;

/** Who is answering: the signed-in person, or the one the link was signed for. */
export type FeedbackWho = { sessionMemberId?: string | null; m?: string | null; t?: string | null };

function personOf(eventId: string, who: FeedbackWho): string | null {
  if (who.m && who.t && UUID_RE.test(who.m) && verifyFeedbackLink(who.m, eventId, who.t)) return who.m;
  if (who.sessionMemberId && UUID_RE.test(who.sessionMemberId)) return who.sessionMemberId;
  return null;
}

// ── The public form ──────────────────────────────────────────────────────────

export type FeedbackFormView =
  | {
      state: "open";
      eventId: string;
      slug: string;
      title: string;
      when: string;
      /** The form's own questions, asked once. */
      questions: FormQuestion[];
      /** Asked once for each session ticked; none when the form has no sessions. */
      perSession: FormQuestion[];
      sessions: FeedbackSession[];
      level: Anonymity;
      options: Anonymity[];
      /** "Monday 17 November": the last day it takes answers. */
      replyBy: string;
    }
  | { state: "closed"; eventId: string; slug: string; title: string; when: string; closedOn: string }
  | { state: "answered" | "not_yet" | "not_booked"; eventId: string; slug: string; title: string; when: string };

/**
 * The form a person is shown, by the event's address. Null when there is no
 * such event, or nobody it could be for (no link, not signed in): the page
 * answers 404.
 */
export async function feedbackFormFor(slug: string, who: FeedbackWho, now: Date = new Date()): Promise<FeedbackFormView | null> {
  const [ev] = await db.select({ id: events.id }).from(events).where(eq(events.slug, slug)).limit(1);
  if (!ev) return null;
  const bits = await eventBits(ev.id);
  if (!bits || bits.cancelledAt) return null;
  const memberId = personOf(bits.id, who);
  if (!memberId) return null;
  const base = { eventId: bits.id, slug: bits.slug, title: bits.title, when: eventDays(bits.startsAt, bits.endsAt) };
  if (!(await isBooker(bits.id, memberId))) return { state: "not_booked", ...base };
  if (endOf(bits).getTime() > now.getTime()) return { state: "not_yet", ...base };
  const settings = await loadSettings(bits.id);
  const closeDay = closeDayOf(bits, settings);
  if (isFeedbackClosed(closeDay, londonDayKey(now))) return { state: "closed", ...base, closedOn: dayMonthKey(closeDay) };
  if (await hasAnswered(bits.id, memberId)) return { state: "answered", ...base };
  const formId = await ensureFeedbackFormFor(bits.id);
  const all = await activeQuestions(formId);
  const perSession = settings.sessions.length ? all.filter((q) => q.perSession) : [];
  return {
    state: "open",
    ...base,
    questions: all.filter((q) => !q.perSession),
    perSession,
    sessions: perSession.length ? settings.sessions : [],
    level: settings.anonymity,
    options: anonymityOptions(settings.anonymity, settings.letChoose),
    replyBy: weekdayDayMonthKey(closeDay),
  };
}

/** Midnight UTC of a time's day: all an anonymous answer keeps of when it was given. */
const dayOnly = (d: Date): Date => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

export type FeedbackSubmitResult = { ok: true } | { ok: false; errors: Record<string, string> } | { ok: false; reason: "answered" | "refused" | "closed" };

/**
 * Store a person's answers, once. `picked` is their choice of setting, honoured
 * only when the organiser lets them choose and only towards more privacy.
 */
export async function submitFeedback(eventId: string, who: FeedbackWho, post: FeedbackPost, picked: unknown, now: Date = new Date()): Promise<FeedbackSubmitResult> {
  const bits = await eventBits(eventId);
  if (!bits || bits.cancelledAt) return { ok: false, reason: "refused" };
  const memberId = personOf(bits.id, who);
  if (!memberId || !(await isBooker(bits.id, memberId)) || endOf(bits).getTime() > now.getTime()) return { ok: false, reason: "refused" };
  const settings = await loadSettings(bits.id);
  if (isFeedbackClosed(closeDayOf(bits, settings), londonDayKey(now))) return { ok: false, reason: "closed" };
  const formId = await ensureFeedbackFormFor(bits.id);
  const anonymity = resolveAnonymity(settings.anonymity, settings.letChoose, picked);
  const all = await activeQuestions(formId);
  const own = all.filter((q) => !q.perSession);
  const perSession = settings.sessions.length ? all.filter((q) => q.perSession) : [];
  // Only sessions the form lists, each once, in the form's order.
  const attended = settings.sessions.filter((s) => post.attended.includes(s.id));

  try {
    return await db.transaction(async (tx) => {
      // The once-each claim first: a second answer from the same person (two
      // tabs, a double click) finds the row and stores nothing.
      const claimed = await tx.insert(eventFeedbackRespondents).values({ eventId: bits.id, memberId }).onConflictDoNothing().returning({ m: eventFeedbackRespondents.memberId });
      if (claimed.length === 0) return { ok: false as const, reason: "answered" as const };
      const saved = await saveSubmission(formId, post.answers, { tx, questions: own });
      // Each session's answers, checked as their own form, so a required
      // question is required for every session ticked and none other.
      const errors: Record<string, string> = saved.ok ? {} : { ...saved.errors };
      const sessionSaves: { session: FeedbackSession; submissionId: string }[] = [];
      for (const s of perSession.length ? attended : []) {
        const r = await saveSubmission(formId, post.sessions[s.id] ?? {}, { tx, questions: perSession });
        if (r.ok) sessionSaves.push({ session: s, submissionId: r.submissionId });
        else for (const [q, e] of Object.entries(r.errors)) errors[`${sessionPrefix(s.id)}${q}`] = e;
      }
      if (!saved.ok || Object.keys(errors).length > 0) throw new InvalidAnswers(errors);
      const ids = [saved.submissionId, ...sessionSaves.map((x) => x.submissionId)];
      if (anonymity === "anonymous") {
        const day = dayOnly(now);
        await tx.update(formSubmissions).set({ createdAt: day, updatedAt: day }).where(inArray(formSubmissions.id, ids));
        await tx.update(formAnswers).set({ createdAt: day, updatedAt: day }).where(inArray(formAnswers.submissionId, ids));
      }
      await tx.insert(eventFeedbackResponses).values({ submissionId: saved.submissionId, eventId: bits.id, anonymity, memberId: anonymity === "anonymous" ? null : memberId });
      if (sessionSaves.length) {
        await tx
          .insert(eventFeedbackSessionAnswers)
          .values(sessionSaves.map((x) => ({ submissionId: x.submissionId, responseId: saved.submissionId, sessionId: x.session.id, sessionLabel: x.session.label })));
      }
      return { ok: true as const };
    });
  } catch (e) {
    if (e instanceof InvalidAnswers) return { ok: false, errors: e.errors };
    throw e;
  }
}

class InvalidAnswers extends Error {
  constructor(readonly errors: Record<string, string>) {
    super("invalid answers");
  }
}

// ── The organiser's screen ───────────────────────────────────────────────────

function emailStatus(ev: EventBits, s: FeedbackSettings, now: Date): FeedbackEmailStatus {
  if (s.sentAt) return "sent";
  if (ev.cancelledAt) return "cancelled";
  if (!s.emailEnabled) return "off";
  const today = londonDayKey(now);
  return feedbackSendDay(ev, s.sendAfterDays) < shiftDayKey(today, -FEEDBACK_CATCH_UP_DAYS) ? "missed" : "scheduled";
}

export async function getFeedbackAdmin(actor: Actor, eventId: string, now: Date = new Date()): Promise<FeedbackAdmin> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "read");
  const ev = await eventBits(eventId);
  if (!ev) throw new ServiceError("not_found", "No such event.");
  const s = await loadSettings(eventId);
  const [n] = await db.select({ n: count() }).from(eventFeedbackResponses).where(eq(eventFeedbackResponses.eventId, eventId));
  return {
    formId: s.formId,
    anonymity: s.anonymity,
    letChoose: s.letChoose,
    emailEnabled: s.emailEnabled,
    sendAfterDays: s.sendAfterDays,
    sendOn: feedbackSendDay(ev, s.sendAfterDays),
    emailStatus: emailStatus(ev, s, now),
    sentAt: s.sentAt ? s.sentAt.toISOString() : null,
    recipientCount: s.recipientCount,
    eligible: await eligibleCount(eventId),
    responses: Number(n?.n ?? 0),
    sessions: s.sessions,
    ended: endOf(ev).getTime() <= now.getTime(),
    openDays: s.openDays,
    closesOn: closeDayOf(ev, s),
    closed: isFeedbackClosed(closeDayOf(ev, s), londonDayKey(now)),
    reportSentAt: s.reportSentAt ? s.reportSentAt.toISOString() : null,
  };
}

export type FeedbackSettingsPatch = { anonymity?: unknown; letChoose?: unknown; emailEnabled?: unknown; sendAfterDays?: unknown; openDays?: unknown };

/**
 * Change the event's feedback settings. Who sees names applies to answers
 * given from now on: an answer keeps the setting it was given under, because
 * that is what its writer was told. The email's day and switch, and how long
 * the feedback stays open, are fixed once the email has gone: it named the day.
 */
export async function updateFeedbackSettings(actor: Actor, eventId: string, patch: FeedbackSettingsPatch, now: Date = new Date()): Promise<FeedbackAdmin> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "write");
  const s = await loadSettings(eventId);
  const set: Partial<typeof eventFeedback.$inferInsert> = {};
  if (patch.anonymity !== undefined) {
    if (!isAnonymity(patch.anonymity)) throw new ServiceError("invalid", "Choose who sees names.");
    set.anonymity = patch.anonymity;
  }
  if (patch.letChoose !== undefined) set.letChoose = patch.letChoose === true;
  if (patch.emailEnabled !== undefined || patch.sendAfterDays !== undefined || patch.openDays !== undefined) {
    if (s.sentAt) throw new ServiceError("invalid", "The feedback email has already gone.");
    if (patch.openDays !== undefined) {
      if (!isFeedbackOpenDays(patch.openDays)) throw new ServiceError("invalid", "Choose how long feedback stays open.");
      set.openDays = patch.openDays;
    }
    if (patch.emailEnabled !== undefined) set.emailEnabled = patch.emailEnabled === true;
    if (patch.sendAfterDays !== undefined) {
      if (!isFeedbackSendDays(patch.sendAfterDays)) throw new ServiceError("invalid", "Choose when the email goes.");
      set.sendAfterDays = patch.sendAfterDays;
    }
  }
  await db
    .insert(eventFeedback)
    .values({ eventId, ...set })
    .onConflictDoUpdate({ target: eventFeedback.eventId, set: { ...set, updatedAt: new Date() } });
  return getFeedbackAdmin(actor, eventId, now);
}

/**
 * The sessions the per-session questions are asked about: the organiser's
 * list, kept by id so a renamed session keeps its answers. A session removed
 * keeps the answers already given about it, under the label it had.
 */
export async function setFeedbackSessions(actor: Actor, eventId: string, input: readonly { id?: unknown; label?: unknown }[], now: Date = new Date()): Promise<FeedbackAdmin> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "write");
  const r = normaliseSessions(input);
  if (!r.ok) throw new ServiceError("invalid", r.error);
  await db
    .insert(eventFeedback)
    .values({ eventId, sessions: r.value })
    .onConflictDoUpdate({ target: eventFeedback.eventId, set: { sessions: r.value, updatedAt: new Date() } });
  return getFeedbackAdmin(actor, eventId, now);
}

// ── Results ──────────────────────────────────────────────────────────────────

/**
 * Every response, each with a name only where the setting it was given under
 * shows one to the organisers. The same reading serves the screen, the CSV
 * and the MCP tool, so none of them can show more than the others.
 */
async function readResponses(eventId: string): Promise<FeedbackResponse[]> {
  const rows = await db
    .select({ id: eventFeedbackResponses.submissionId, anonymity: eventFeedbackResponses.anonymity, memberId: eventFeedbackResponses.memberId, createdAt: formSubmissions.createdAt })
    .from(eventFeedbackResponses)
    .innerJoin(formSubmissions, eq(formSubmissions.id, eventFeedbackResponses.submissionId))
    .where(eq(eventFeedbackResponses.eventId, eventId))
    .orderBy(asc(formSubmissions.createdAt), asc(eventFeedbackResponses.submissionId));
  const namedIds = rows.filter((r) => showsName(r.anonymity) && r.memberId).map((r) => r.memberId!);
  const names = new Map(
    namedIds.length
      ? (await db.select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(inArray(members.id, namedIds))).map((m) => [m.id, nameOf(m)])
      : [],
  );
  const children = rows.length
    ? await db
        .select()
        .from(eventFeedbackSessionAnswers)
        .where(
          inArray(
            eventFeedbackSessionAnswers.responseId,
            rows.map((r) => r.id),
          ),
        )
    : [];
  const answers = await readSubmissions([...rows.map((r) => r.id), ...children.map((c) => c.submissionId)]);
  return rows.map((r) => ({
    id: r.id,
    anonymity: r.anonymity,
    name: showsName(r.anonymity) && r.memberId ? (names.get(r.memberId) ?? null) : null,
    day: londonDayKey(r.createdAt),
    answers: answers.get(r.id) ?? [],
    sessions: children.filter((c) => c.responseId === r.id).map((c) => ({ id: c.sessionId, label: c.sessionLabel, answers: answers.get(c.submissionId) ?? [] })),
  }));
}

/** Each session's results, in the order the form lists its sessions today
 *  (a session since removed comes after, under the label it had). */
function sessionResults(responses: readonly FeedbackResponse[], listed: readonly FeedbackSession[]): SessionResults[] {
  const seen = new Map<string, string>();
  for (const s of listed) seen.set(s.id, s.label);
  for (const r of responses) for (const s of r.sessions) if (!seen.has(s.id)) seen.set(s.id, s.label);
  return [...seen.entries()]
    .map(([id, label]) => {
      const about = responses.flatMap((r) => r.sessions.filter((s) => s.id === id).map((s) => ({ ...r, answers: s.answers, sessions: [] })));
      return { id, label, answered: about.length, questions: summarise(about) };
    })
    .filter((s) => s.answered > 0);
}

export async function getFeedbackResults(actor: Actor, eventId: string): Promise<FeedbackResults> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "read");
  const responses = await readResponses(eventId);
  return {
    total: responses.length,
    eligible: await eligibleCount(eventId),
    questions: summarise(responses),
    sessions: sessionResults(responses, (await loadSettings(eventId)).sessions),
    responses,
    canFindWriter: holdsRole(actor, "superadmin") && !actor?.viaKey && responses.some((r) => r.anonymity === "hidden"),
  };
}

/** The answers as a spreadsheet: one row per response, one column per
 *  question, the name filled only where the setting shows it. */
export async function exportFeedbackCsv(actor: Actor, eventId: string): Promise<{ filename: string; csv: string }> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "No such event.");
  await assertEventAccess(actor, eventId, "read");
  const ev = await eventBits(eventId);
  if (!ev) throw new ServiceError("not_found", "No such event.");
  const responses = await readResponses(eventId);
  const cols = new Map<string, { label: string; position: number }>();
  for (const r of responses) for (const a of r.answers) cols.set(a.questionId, { label: a.label, position: a.position });
  const ordered = [...cols.entries()].sort((a, b) => a[1].position - b[1].position);
  // A column per session and per-session question: "Workshop A: How was it?".
  const sessionCols = new Map<string, { label: string; position: number; order: number }>();
  const listed = (await loadSettings(eventId)).sessions;
  for (const r of responses)
    for (const s of r.sessions)
      for (const a of s.answers) {
        const order = listed.findIndex((x) => x.id === s.id);
        sessionCols.set(`${s.id}:${a.questionId}`, { label: `${s.label}: ${a.label}`, position: a.position, order: order < 0 ? listed.length : order });
      }
  const orderedSessions = [...sessionCols.entries()].sort((a, b) => a[1].order - b[1].order || a[1].position - b[1].position);
  const header = ["Given on", "Name", "Who sees names", ...ordered.map(([, c]) => c.label), ...orderedSessions.map(([, c]) => c.label)];
  const rows = responses.map((r) => {
    const by = new Map<string, AnswerSnapshot>(r.answers.map((a) => [a.questionId, a]));
    const bySession = new Map<string, AnswerSnapshot>(r.sessions.flatMap((s) => s.answers.map((a) => [`${s.id}:${a.questionId}`, a] as const)));
    return [
      r.day,
      r.name ?? "",
      ANONYMITY_LABELS[r.anonymity],
      ...ordered.map(([id]) => (by.get(id) ? answerText(by.get(id)!.value) : "")),
      ...orderedSessions.map(([key]) => (bySession.get(key) ? answerText(bySession.get(key)!.value) : "")),
    ];
  });
  await recordAudit({ actor, action: "export.event_feedback", subjectLabel: ev.title, detail: { eventId, rows: rows.length } });
  return { filename: `${ev.slug}-feedback.csv`, csv: toCsv(header, rows) };
}

/**
 * Who wrote an answer given under "Hidden from organisers": a superadmin's
 * look-up, for an abusive answer, signed in (never with an API key), and on
 * the audit trail. A named answer already shows its name; an anonymous one
 * has nobody to find.
 */
export async function findFeedbackWriter(actor: Actor, eventId: string, responseId: string): Promise<{ name: string; email: string | null }> {
  assertSuperadmin(actor);
  if (actor?.viaKey) throw new ServiceError("forbidden", "Finding who wrote an answer is done in Harbour, signed in.");
  if (!UUID_RE.test(eventId) || !UUID_RE.test(responseId)) throw new ServiceError("not_found", "No such answer.");
  const [r] = await db
    .select({ anonymity: eventFeedbackResponses.anonymity, memberId: eventFeedbackResponses.memberId })
    .from(eventFeedbackResponses)
    .where(and(eq(eventFeedbackResponses.submissionId, responseId), eq(eventFeedbackResponses.eventId, eventId)))
    .limit(1);
  if (!r) throw new ServiceError("not_found", "No such answer.");
  if (r.anonymity !== "hidden" || !r.memberId) throw new ServiceError("invalid", r.anonymity === "anonymous" ? "This answer is anonymous: nobody can find who wrote it." : "This answer already shows its name.");
  const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, r.memberId)).limit(1);
  if (!m) throw new ServiceError("not_found", "The person who wrote this answer is no longer on record.");
  const ev = await eventBits(eventId);
  const name = nameOf(m);
  await recordAudit({ actor, action: "event.feedback_writer_found", subjectId: r.memberId, subjectLabel: name, detail: { eventId, event: ev?.title ?? null } });
  return { name, email: m.email };
}

// ── The email ────────────────────────────────────────────────────────────────

/** A day falls due on `today` when it is today, or within the catch-up for a
 *  missed run: never earlier, and never weeks late. */
const isDue = (day: string, today: string): boolean => day <= today && day >= shiftDayKey(today, -FEEDBACK_CATCH_UP_DAYS);

/**
 * The daily job, three sends, each once per event:
 *  - the feedback email, on the day the organiser chose, to the people who came
 *    and have not answered;
 *  - the reminder, two days before it closes, to those still not answered,
 *    only where the email went;
 *  - the report to the organisers, the day after it closes, where the email
 *    reached somebody or anybody answered.
 * An event that is cancelled or off the site sends nothing.
 */
export async function runFeedbackEmails(now: Date = new Date()): Promise<{ events: number; sent: number; reminders: number; reports: number }> {
  // Dormant, nothing goes, and nothing is marked as gone: each still leaves on
  // its day once the keys are set.
  if (!isEmailConfigured()) return { events: 0, sent: 0, reminders: 0, reports: 0 };
  const today = londonDayKey(now);
  // Wide enough for the longest wait (a week after), the longest opening (two
  // weeks), the catch-up and a multi-day event; the day tests below are the
  // real filter.
  const since = new Date(now.getTime() - 60 * 86_400_000);
  const candidates = await db
    .select({ id: events.id, slug: events.slug, title: events.title, startsAt: events.startsAt, endsAt: events.endsAt, published: events.published, cancelledAt: events.cancelledAt })
    .from(events)
    .where(and(eq(events.published, true), isNull(events.cancelledAt), gte(events.startsAt, since), lte(events.startsAt, now)));
  let n = 0;
  let sent = 0;
  let reminders = 0;
  let reports = 0;
  for (const ev of candidates) {
    if (endOf(ev).getTime() > now.getTime()) continue;
    let s = await loadSettings(ev.id);
    if (!s.sentAt && s.emailEnabled && isDue(feedbackSendDay(ev, s.sendAfterDays), today)) {
      n += 1;
      sent += await sendFeedbackEmail(ev, closeDayOf(ev, { ...s, sentAt: now }), now);
      s = await loadSettings(ev.id);
    }
    const closeDay = closeDayOf(ev, s);
    if (s.sentAt && !s.reminderSentAt && !isFeedbackClosed(closeDay, today) && isDue(shiftDayKey(closeDay, -FEEDBACK_REMINDER_DAYS_BEFORE), today)) {
      reminders += await sendFeedbackReminder(ev, closeDay);
    }
    if (!s.reportSentAt && isDue(shiftDayKey(closeDay, 1), today)) {
      const answered = await responseCount(ev.id);
      if (answered > 0 || (s.sentAt && s.recipientCount > 0)) reports += await sendFeedbackReport(ev, closeDay);
    }
  }
  return { events: n, sent, reminders, reports };
}

async function responseCount(eventId: string): Promise<number> {
  const [r] = await db.select({ n: count() }).from(eventFeedbackResponses).where(eq(eventFeedbackResponses.eventId, eventId));
  return Number(r?.n ?? 0);
}

/** The email and the reminder: one per person, each with their own link. */
/** `stopped`: SES did not take them all, so nothing is marked done and the next
 *  daily run takes the rest. */
async function sendToAttendees(ev: EventBits, key: "event-feedback" | "event-feedback-reminder", closeDay: string): Promise<{ sent: number; stopped: boolean }> {
  const recipients = await feedbackRecipients(ev.id);
  const date = eventDays(ev.startsAt, ev.endsAt);
  const rendered = new Map<string, { html: string; text: string }>();
  let subject = "";
  for (const r of recipients) {
    const out = await resolveSystemEmail(key, {
      vars: { first_name: r.firstName, event_title: ev.title, event_date: date, closing_date: weekdayDayMonthKey(closeDay) },
      ctaUrl: `${BASE_URL}${feedbackLink(ev.slug, ev.id, r.id)}`,
    });
    subject = out.subject;
    rendered.set(r.id, { html: out.email.html, text: out.email.text });
  }
  if (!recipients.length) return { sent: 0, stopped: false };
  const notices = eventNotices(subject, `${key}:${ev.id}`);
  let stopped = false;
  const sent = await deliverEventEmail({ recipients, subject, render: (m) => rendered.get(m.id)!, kind: key, sentBy: "system", onceKey: `${key}:${ev.id}`, onMissed: notices.onMissed, onUnreached: () => void (stopped = true) });
  await notices.tell();
  return { sent, stopped };
}

async function sendFeedbackEmail(ev: EventBits, closeDay: string, now: Date): Promise<number> {
  await ensureFeedbackFormFor(ev.id);
  const { sent: count, stopped } = await sendToAttendees(ev, "event-feedback", closeDay);
  if (stopped) return count;
  await db
    .insert(eventFeedback)
    .values({ eventId: ev.id, sentAt: now, recipientCount: count })
    .onConflictDoUpdate({ target: eventFeedback.eventId, set: { sentAt: now, recipientCount: count, updatedAt: new Date() } });
  return count;
}

async function sendFeedbackReminder(ev: EventBits, closeDay: string): Promise<number> {
  const { sent: count, stopped } = await sendToAttendees(ev, "event-feedback-reminder", closeDay);
  if (stopped) return count;
  await db.update(eventFeedback).set({ reminderSentAt: new Date(), updatedAt: new Date() }).where(eq(eventFeedback.eventId, ev.id));
  return count;
}

/**
 * Who the report goes to: the event's organisers or, for an event with none,
 * the Events admins, who run it. Live records only.
 */
export async function feedbackReportRecipients(eventId: string): Promise<{ id: string; email: string; firstName: string }[]> {
  const organisers = (await eventOrganiserRecipients(eventId)).filter((o) => o.email);
  if (organisers.length) return organisers;
  return (await roleHolderRecipients("events_admin")).filter((o) => o.email);
}

/** The results, for the report: what the results screen shows, read without a
 *  signed-in reader (the job), under the same rules on names. */
export async function feedbackReportContent(eventId: string): Promise<FeedbackReportContent | null> {
  const ev = await eventBits(eventId);
  if (!ev) return null;
  const s = await loadSettings(eventId);
  const responses = await readResponses(eventId);
  return {
    title: ev.title,
    when: eventDaysInWords(ev.startsAt, ev.endsAt),
    closedOn: closeDayOf(ev, s),
    anonymity: s.anonymity,
    letChoose: s.letChoose,
    answered: responses.length,
    eligible: await eligibleCount(eventId),
    questions: summarise(responses),
    sessions: sessionResults(responses, s.sessions),
    settingOf: Object.fromEntries(responses.map((r) => [r.id, r.anonymity])),
  };
}

async function sendFeedbackReport(ev: EventBits, closeDay: string): Promise<number> {
  const content = await feedbackReportContent(ev.id);
  const recipients = await feedbackReportRecipients(ev.id);
  let count = 0;
  if (content && recipients.length) {
    const pdf = await feedbackReportPdf(content);
    const vars = { event_title: ev.title, event_date: eventDays(ev.startsAt, ev.endsAt), closed_on: dayMonthKey(closeDay), answered: String(content.answered), eligible: String(content.eligible) };
    const rendered = new Map<string, { html: string; text: string }>();
    let subject = "";
    for (const r of recipients) {
      const out = await resolveSystemEmail("event-feedback-report", { vars: { ...vars, first_name: r.firstName }, ctaUrl: `${BASE_URL}/admin/events/${ev.id}?tab=feedback` });
      subject = out.subject;
      rendered.set(r.id, { html: out.email.html, text: out.email.text });
    }
    const notices = eventNotices(subject, `event-feedback-report:${ev.id}`);
    count = await deliverEventEmail({
      onMissed: notices.onMissed,
      recipients,
      subject,
      render: (m) => rendered.get(m.id)!,
      kind: "event-feedback-report",
      sentBy: "system",
      onceKey: `event-feedback-report:${ev.id}`,
      attachments: [{ filename: feedbackReportFilename(ev.slug), contentType: "application/pdf", content: pdf }],
    });
    await notices.tell();
  }
  await db
    .insert(eventFeedback)
    .values({ eventId: ev.id, reportSentAt: new Date() })
    .onConflictDoUpdate({ target: eventFeedback.eventId, set: { reportSentAt: new Date(), updatedAt: new Date() } });
  return count;
}
