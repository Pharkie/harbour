import { and, eq, isNull } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventProposalCalls, eventReminders } from "../db/schema/index.js";
import { aloneLine } from "../lib/api-key-rules.js";
import { reminderSendAt } from "../lib/event-reminders.js";
import { londonLocalToUtc } from "../lib/format.js";
import { ServiceError } from "./authz.js";
import type { MembershipAsIf } from "./renewal-reminders.js";

// 🛑 AN EMAIL DUE WITHIN A DAY IS HARBOUR'S ALONE (docs/agents.md §4). An
// agent's change runs at once and its owner reads it afterwards in "By an
// agent", where taking the event off the site or the reminder away stops what
// it scheduled. An email it would have Harbour send sooner than
// `SOON_EMAIL_HOURS` leaves no time to read it first, so the call is refused,
// as a call Harbour keeps to itself, before it runs. Every route a key runs
// that times an email comes through here:
//
//   event_reminders        a reminder added, or the one to those booked on
//   change_live_event      the start (reminders, feedback) or end (feedback),
//                          and a speaker added (their briefing goes at once)
//   publish_event          its reminders, calls held while it was off, and
//                          the speakers' and hosts' briefing (sent at once)
//   set_submissions_close  the issue's unsent calls for contributions, and on
//                          an issue with no deadline and no calls yet, the
//                          default calls its first deadline creates
//   set_membership_dates   a renewal reminder, annual check or card-expiry
//                          notice the new date or status would bring due
//                          (`membershipEmailSoon`)
//
// The rest that time an email are Harbour's alone outright (conference_calls,
// issue_calls, cancel_event, cancel_booking), or act only on a draft, which
// sends nothing until publish_event asks (update_event_draft, proposal_form).

export const SOON_EMAIL_HOURS = 24;

/** A refusal in Harbour's-alone words, from a route's check rather than its
 *  rule: services/api-key-guard.ts answers it as `aloneOf` refusals are
 *  answered, recorded for the key's owner and its dry run marked so. */
export class HarboursAlone extends ServiceError {
  constructor(rule: { what: string; where: string }) {
    super("forbidden", aloneLine(rule));
    this.name = "HarboursAlone";
  }
}

/** Refused when any of `sendAts` (each a time Harbour would send an email
 *  because of the call) falls before `SOON_EMAIL_HOURS` from now. Pass only
 *  times that would send: a reminder already past never does. */
export function assertNoSoonEmail(sendAts: Iterable<Date>, where: string, now: number = Date.now()): void {
  const until = now + SOON_EMAIL_HOURS * 3_600_000;
  for (const at of sendAts) {
    if (at.getTime() < until) throw new HarboursAlone({ what: `have Harbour send an email within ${SOON_EMAIL_HOURS} hours`, where });
  }
}

/** When the speakers' and hosts' briefing would go because of this call: now,
 *  when somebody on the event (or newly added by it) has not had it
 *  (services/event-speaker-emails.ts). Empty when nothing would send. */
export async function briefingTimes(eventId: string, opts: { members?: string[]; addresses?: string[]; publishing?: boolean } = {}, now: number = Date.now()): Promise<Date[]> {
  const { briefingGoesNow } = await import("./event-speaker-emails.js");
  return (await briefingGoesNow(eventId, opts)) ? [new Date(now)] : [];
}

/** When each of an event's unsent reminders would send were it on the site
 *  and starting at `startsAt`: only those still ahead, since a reminder whose
 *  time has passed is never sent (services/event-reminders.ts). */
export async function reminderTimes(eventId: string, startsAt: Date, now: number = Date.now()): Promise<Date[]> {
  const rows = await db
    .select({ offsetDays: eventReminders.offsetDays })
    .from(eventReminders)
    .where(and(eq(eventReminders.eventId, eventId), isNull(eventReminders.sentAt)));
  return rows.map((r) => reminderSendAt(startsAt, r.offsetDays)).filter((at) => at.getTime() > now);
}

/** When the feedback email to those booked would go were the event at these
 *  times: the start of its London day, or the event's end if later, since the
 *  daily run sends it on that day once the event is over
 *  (services/event-feedback.ts `runFeedbackEmails`). Null when it went
 *  already, is off, or its day is past the run's catch-up. */
export async function feedbackTime(eventId: string, ev: { startsAt: Date; endsAt: Date | null }, now: Date = new Date()): Promise<Date | null> {
  const { pendingFeedbackDay } = await import("./event-feedback.js");
  const day = await pendingFeedbackDay(eventId, ev, now);
  if (!day) return null;
  const dayStart = londonLocalToUtc(`${day}T00:00`);
  const end = ev.endsAt ?? ev.startsAt;
  return dayStart.getTime() > end.getTime() ? dayStart : end;
}

/** Whether the daily reminder run would email this membership within the
 *  next `SOON_EMAIL_HOURS` were it as `asIf` leaves it: a renewal reminder,
 *  the annual check of a membership nobody bills, or the notice that its
 *  saved card runs out, not yet sent. Asked of
 *  the run now and a day on, since a reminder's window opens by the day. */
export async function membershipEmailSoon(asIf: MembershipAsIf, now: number = Date.now()): Promise<boolean> {
  const { collectDueAnnualChecks, collectDueCardExpiryReminders, collectDueMembershipReminders } = await import("./renewal-reminders.js");
  for (const at of [now, now + SOON_EMAIL_HOURS * 3_600_000]) {
    const when = new Date(at);
    if ((await collectDueMembershipReminders(when, asIf)).length > 0) return true;
    if ((await collectDueAnnualChecks(when, asIf)).length > 0) return true;
    if ((await collectDueCardExpiryReminders(when, asIf)).length > 0) return true;
  }
  return false;
}

/** When each of an event's unsent call-for-proposals emails would send once it
 *  is on the site: one whose day has passed while it was off goes with the
 *  next daily run (services/conference-calls.ts), so it is due now. */
export async function callTimes(eventId: string): Promise<Date[]> {
  const rows = await db
    .select({ sendAt: eventProposalCalls.sendAt })
    .from(eventProposalCalls)
    .where(and(eq(eventProposalCalls.eventId, eventId), isNull(eventProposalCalls.sentAt)));
  return rows.map((r) => r.sendAt);
}
