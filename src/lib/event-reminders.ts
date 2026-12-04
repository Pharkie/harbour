// Automated event reminders: the fixed set of "how far before the event" offsets
// an organiser can pick. Pure + client-safe shared vocabulary (see CLAUDE.md) —
// the event editor renders these options and the service validates against them.
// The "who" (audience) and "what" (a templated system email) live elsewhere;
// this is just the "when".

import { londonDayKey, londonLocalToUtc, londonTime, shiftDayKey } from "./format.js";

export type ReminderOffset = { days: number; label: string };

export const REMINDER_OFFSETS: ReminderOffset[] = [
  { days: 28, label: "4 weeks before" },
  { days: 21, label: "3 weeks before" },
  { days: 14, label: "2 weeks before" },
  { days: 7, label: "1 week before" },
  { days: 5, label: "5 days before" },
  { days: 3, label: "3 days before" },
  { days: 1, label: "1 day before" },
];

export const REMINDER_OFFSET_DAYS: number[] = REMINDER_OFFSETS.map((o) => o.days);

export function isReminderOffset(days: number): boolean {
  return REMINDER_OFFSET_DAYS.includes(days);
}

export function reminderOffsetLabel(days: number): string {
  return REMINDER_OFFSETS.find((o) => o.days === days)?.label ?? `${days} days before`;
}

/**
 * The send time for a reminder: `days` London calendar days before the event
 * starts, at the event's own London wall-clock time.
 *
 * 🛑 CALENDAR DAYS, NOT `days * 86_400_000`. Across a clock change a 24-hour
 * step keeps the instant and moves the hour: "1 week before" a 10:00 GMT event
 * on Sat 31 Oct would go at 11:00 BST on Sat 24 Oct. The seconds carry over
 * as they are (London's offset is whole minutes).
 */
export function reminderSendAt(startsAt: Date, days: number): Date {
  const day = shiftDayKey(londonDayKey(startsAt), -days);
  const subMinute = ((startsAt.getTime() % 60_000) + 60_000) % 60_000;
  return new Date(londonLocalToUtc(`${day}T${londonTime(startsAt)}`).getTime() + subMinute);
}
