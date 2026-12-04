// Emails scheduled against a date that belongs to something else: an issue's
// submissions deadline (journal calls) and a conference's closing day for
// proposals (conference calls). When each one goes, which email a row sends,
// and what state it is in. Pure + client-safe shared vocabulary (see
// CLAUDE.md): the screens render these and services/scheduled-emails.ts
// validates against them.

import { londonDayKey, londonLocalToUtc } from "./format.js";

// ── Which email ──────────────────────────────────────────────────────────────

/**
 * Which email a row sends. Per row, not per position: a call may have none,
 * one or six, and two of them may send the same email.
 */
export type CallTemplate = {
  /** Stored on the row (`kind`). */
  id: "call" | "reminder";
  /** What the screens call it. */
  label: string;
  /** The catalogued copy it renders: a SystemEmailKey, named as a string so
   *  this file stays free of the catalogue's imports. */
  systemEmailKey: string;
};

export const isTemplateIn = (list: readonly CallTemplate[], id: unknown): id is CallTemplate["id"] => list.some((t) => t.id === id);

/** The template a stored id names, or the first when it names none. */
export const templateOf = (list: readonly CallTemplate[], id: string): CallTemplate => list.find((t) => t.id === id) ?? list[0]!;

// ── When ─────────────────────────────────────────────────────────────────────

export type CallOffset = { days: number; label: string };

/**
 * How far before the closing day an email may go. Whole weeks, because these
 * lead times are measured in weeks. The list is the picker AND the
 * validation, so a hand-made POST cannot store 400 days.
 */
export const CALL_OFFSETS: CallOffset[] = [
  { days: 168, label: "24 weeks before" },
  { days: 112, label: "16 weeks before" },
  { days: 84, label: "12 weeks before" },
  { days: 56, label: "8 weeks before" },
  { days: 42, label: "6 weeks before" },
  { days: 28, label: "4 weeks before" },
  { days: 21, label: "3 weeks before" },
  { days: 14, label: "2 weeks before" },
  { days: 7, label: "1 week before" },
];

export const isCallOffset = (days: number): boolean => CALL_OFFSETS.some((o) => o.days === days);

export const callOffsetLabel = (days: number): string => CALL_OFFSETS.find((o) => o.days === days)?.label ?? `${days} days before`;

/**
 * The time of day these emails go, London: 09:00 because they are read at a
 * desk. The journal's is a setting (one time for every journal email); a
 * conference's is this constant.
 */
export const DEFAULT_SEND_AT_TIME = "09:00";

/** The times the journal's setting offers. A closed list, so the column cannot
 *  hold "9am" or "25:00". */
export const SEND_AT_TIMES: string[] = ["07:00", "08:00", "09:00", "10:00", "11:00", "12:00", "14:00", "16:00", "18:00"];

export const normaliseSendTime = (t: unknown): string => (typeof t === "string" && SEND_AT_TIMES.includes(t) ? t : DEFAULT_SEND_AT_TIME);

/**
 * When an email goes: `days` before the closing DAY (London, "YYYY-MM-DD"), at
 * the send time, London wall-clock.
 *
 * 🛑 CALENDAR ARITHMETIC, NOT `getTime() - days * 86_400_000`. Subtracting
 * milliseconds crosses a DST boundary somewhere between January and July every
 * year and lands the send an hour out. So: step back `days` days on the
 * calendar from noon UTC (never near a DST switch), then put the send time on
 * that day as London wall-clock.
 */
export function callSendAt(closeDay: string, days: number, sendAtTime: string = DEFAULT_SEND_AT_TIME): Date {
  const [y, m, d] = closeDay.split("-").map(Number);
  const day = new Date(Date.UTC(y!, m! - 1, d!, 12) - days * 24 * 60 * 60 * 1000);
  const ymd = `${day.getUTCFullYear()}-${String(day.getUTCMonth() + 1).padStart(2, "0")}-${String(day.getUTCDate()).padStart(2, "0")}`;
  return londonLocalToUtc(`${ymd}T${normaliseSendTime(sendAtTime)}`);
}

/** `YYYY-MM-DD`, as a date input reads and writes it. */
export const CALL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The same instant from a day somebody PICKED rather than one an offset
 * computed: the date is what an editor sets, and the offset is only how the
 * default was arrived at. The clock still comes from the send time, through
 * the same London conversion.
 */
export function callSendAtOn(dayKey: string, sendAtTime: string = DEFAULT_SEND_AT_TIME): Date {
  return londonLocalToUtc(`${dayKey}T${normaliseSendTime(sendAtTime)}`);
}

// ── One email a morning ──────────────────────────────────────────────────────

/** One of a call's emails, as far as the rule below needs it. */
export type CallSibling = { id: string; sendAt: Date };

/**
 * Whether a LATER email of the same call has already come due by `at`, so this
 * one must never send.
 *
 * 🛑 ONE CALL EMAIL A MORNING, WHATEVER HAPPENED BEFORE IT. The daily net sends
 * every unsent row whose moment has passed, and several can pass at once (a
 * conference held unpublished past both its call and its reminder, or a
 * deadline moved earlier). An email whose moment passed unsent gives way to the
 * latest one that is due: that one goes, the earlier ones read "Skipped".
 *
 * "Due" is by LONDON DAY, not by instant, because the net runs at 07:00 UTC and
 * the emails at 09:00: on the morning a reminder is due, a late call released
 * by the net would otherwise go two hours ahead of it. Two emails due at the
 * same instant keep only the later id.
 *
 * `siblings` are the emails that can still send or already have: the caller
 * leaves out one whose schedule was cancelled in Emails, so a reminder the
 * office cancelled does not silence the call it would have followed.
 */
export function callOvertaken(row: CallSibling, siblings: readonly CallSibling[], at: Date): boolean {
  const today = londonDayKey(at);
  const mine = row.sendAt.getTime();
  return siblings.some((s) => {
    if (s.id === row.id || londonDayKey(s.sendAt) > today) return false;
    const theirs = s.sendAt.getTime();
    return theirs > mine || (theirs === mine && s.id > row.id);
  });
}

/** The rows `callOvertaken` weighs: sent, or unsent with a campaign that is
 *  still scheduled. */
export function liveCalls(rows: readonly { id: string; sendAt: Date; sentAt: Date | null; campaignScheduledAt: Date | null }[]): CallSibling[] {
  return rows.filter((r) => r.sentAt != null || r.campaignScheduledAt != null).map((r) => ({ id: r.id, sendAt: r.sendAt }));
}

// ── The daily net ────────────────────────────────────────────────────────────

/**
 * The daily housekeeping job (services/jobs.ts builds its cron from this),
 * which is also the net under every call email: it re-runs an unsent one whose
 * moment has passed. An hour before the renewal reminders; the screens read it
 * to say which morning a late email goes.
 */
export const HOUSEKEEPING_UTC = { hour: 7, minute: 0 } as const;

/** When a daily job at `utc` (hour and minute, UTC, as its cron says) next
 *  runs after `now`. */
export function nextDailyRun(now: Date, utc: { hour: number; minute: number }): Date {
  const run = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), utc.hour, utc.minute));
  if (run.getTime() <= now.getTime()) run.setUTCDate(run.getUTCDate() + 1);
  return run;
}

/** A daily job's cron line, from its UTC time. */
export const dailyCron = (utc: { hour: number; minute: number }): string => `${utc.minute} ${utc.hour} * * *`;

// ── What state a row is in ───────────────────────────────────────────────────

/**
 * What state a call email is in. Derived, never stored: a stored status goes
 * stale the moment the clock passes the send time with nobody looking.
 *
 * `blocked`: the person who scheduled it can no longer send it, so the send has
 * no authority behind it. `held` (conferences): the call is not open, so the
 * email would point at nothing. Both come before the clock, because a send
 * nobody can make is not "Missed" and "Scheduled" would be a lie.
 * `unscheduled`: somebody pressed Cancel schedule on it in Emails.
 * `skipped`: a later email of the same call came due first (`callOvertaken`).
 *
 * 🛑 `late` IS NOT "MISSED". A row whose moment passed unsent goes with the next
 * morning's net, so it reads as scheduled with that day. Only a conference
 * email whose call will have closed by then is `past`.
 */
export type CallStatus = "scheduled" | "late" | "sent" | "past" | "blocked" | "held" | "unscheduled" | "skipped";

export function callStatus(
  row: { sendAt: Date; sentAt: Date | null },
  opts: { now?: Date; schedulerCanSend?: boolean; hold?: string | null; unscheduled?: boolean; overtaken?: boolean; openAtNextRun?: boolean } = {},
): CallStatus {
  const now = opts.now ?? new Date();
  if (row.sentAt) return "sent";
  if (opts.unscheduled) return "unscheduled";
  if (opts.overtaken) return "skipped";
  if (opts.schedulerCanSend === false) return "blocked";
  if (opts.hold) return "held";
  if (row.sendAt.getTime() > now.getTime()) return "scheduled";
  return opts.openAtNextRun === false ? "past" : "late";
}

/** The chip on the row, less `blocked`, which each screen words for who can fix
 *  it. A late one is still scheduled: the line under it gives the day. */
export const CALL_STATUS_LABEL: Record<Exclude<CallStatus, "blocked">, string> = {
  scheduled: "Scheduled",
  late: "Scheduled",
  sent: "Sent",
  past: "Missed",
  held: "On hold",
  unscheduled: "Cancelled",
  skipped: "Skipped",
};

// ── Dates in words ───────────────────────────────────────────────────────────

/** "3 October 2027". Built by hand rather than with `toLocaleDateString` so the
 *  screen, the email and a test all read one string whatever the locale. */
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function formatCallDate(date: Date): string {
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}
