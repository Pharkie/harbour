// Reminders to somebody who was sent the cut-over welcome and has not set up
// (services/welcome-reminders.ts). Client-safe and pure: the People screen reads
// the labels, the daily job the timing.
//
// Days are London calendar days, so a clock change moves nothing.

import { londonDayKey } from "./format.js";

/** Days after the welcome at which each reminder is due, stage 1 first. */
export const WELCOME_REMINDER_DAYS = [14, 28, 56] as const;

/** Nothing is sent this long after the welcome, so a job that was off for
 *  months does not write to somebody who has long stopped expecting it. */
export const WELCOME_REMINDER_LAST_DAY = 84;

/** Never two of these emails (the welcome included) closer together than this. */
export const WELCOME_REMINDER_GAP_DAYS = 7;

/**
 * 🛑 THE START RULE. Only a welcome sent on or after this day is ever reminded.
 * Welcomes sent before reminders existed were sent without them in mind, and
 * the day this ships nobody is emailed by it.
 */
export const WELCOME_REMINDERS_FROM_DAY = "2027-01-01";

/** How many one run sends, oldest welcome first; the rest wait for tomorrow. */
export const WELCOME_REMINDER_BATCH = 200;

/** How many failed sends in one run fail the job, so the usual alert fires. A
 *  run where nothing went fails it too. */
export const WELCOME_REMINDER_FAILURES_MAX = 3;

/** This many transient failures in a row stop the run: the service is down or
 *  the network is, and each further send would claim another person's stage. */
export const WELCOME_REMINDER_TRANSIENT_STOP = 3;

/** True when a transient send error proves nothing left: the name did not
 *  resolve, or nothing accepted the connection. Bun's own words for both (the
 *  app runs on Bun), anchored so an answer from SES never matches. A timeout or
 *  a reset may follow an accepted message, so neither is here. */
export const nothingLeft = (detail: string | undefined): boolean => /^(Unable to connect\.|getaddrinfo (ENOTFOUND|EAI_AGAIN)\b|connect ECONNREFUSED\b)/.test(detail ?? "");

/** The kept copy of a reminder until the send is known to have gone. A row still
 *  holding it was never confirmed: it is not sent again, and not shown as sent. */
export const WELCOME_REMINDER_UNCONFIRMED = "Not confirmed as sent.";

export const welcomeReminderKind = (stage: number): string => `member-welcome-reminder-${stage}`;
export const WELCOME_REMINDER_KINDS = WELCOME_REMINDER_DAYS.map((_, i) => welcomeReminderKind(i + 1));

/** Whole London days from `from` to `to`. */
export const londonDaysBetween = (from: Date, to: Date): number => Math.round((Date.parse(londonDayKey(to)) - Date.parse(londonDayKey(from))) / 86_400_000);

/**
 * The reminder due now, or null. `sentStages` are the stages already sent and
 * `lastSentAt` the latest of the welcome and those. Only the latest stage that
 * has come round is ever offered: somebody who missed one gets one email, not two.
 */
export function welcomeReminderDue(opts: { welcomedAt: Date; sentStages: readonly number[]; lastSentAt: Date; now: Date }): number | null {
  const { welcomedAt, sentStages, lastSentAt, now } = opts;
  if (londonDayKey(welcomedAt) < WELCOME_REMINDERS_FROM_DAY) return null;
  const age = londonDaysBetween(welcomedAt, now);
  if (age > WELCOME_REMINDER_LAST_DAY) return null;
  const stage = WELCOME_REMINDER_DAYS.filter((d) => d <= age).length;
  if (stage === 0 || sentStages.some((s) => s >= stage)) return null;
  if (londonDaysBetween(lastSentAt, now) < WELCOME_REMINDER_GAP_DAYS) return null;
  return stage;
}

/** The People filter's two values (`PeopleFilters.welcome`). Somebody never sent
 *  the welcome is in neither. */
export const WELCOME_STATES = ["not_set_up", "set_up"] as const;
export const WELCOME_STATE_LABEL: Record<string, string> = { not_set_up: "Not set up", set_up: "Set up" };

/** What the People list carries for somebody sent the welcome. Dates are ISO. */
export type WelcomeFollowUp = { sentAt: string; remindedAt: string[]; setUp: boolean };
