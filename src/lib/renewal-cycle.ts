/**
 * WHICH YEAR the annual round is asking a member about — pure date arithmetic,
 * no DB and no env, so it can be asserted without a database.
 *
 * 🛑 EVERY TOUCH MUST BE DATED OFF SOMETHING THE INDIVIDUAL MEMBER OWNS. A
 * touch with no per-member date selects every active member on the same
 * morning. A cycle date that comes from the member's own record staggers the
 * whole membership across the year by construction, and there is no date on
 * which everybody is due at once.
 *
 * Its own module rather than a corner of lib/renewal-reminders.ts because that
 * file is the REMINDER cadence — how many days before a date to write to
 * somebody — and this is which date. They are read together and changed apart.
 */

import { londonDayKey } from "./format.js";

/**
 * The cycle a LIFE member is in: the next anniversary of the day their
 * membership started.
 *
 * 🛑 A LIFE MEMBER HAS NO RENEWAL AND STILL HAS TO BE ASKED: they confirm
 * their contact details and their listing like anyone else, just with no
 * payment. Everybody else is dated off a renewal; `memberships.started_at`
 * gives a life member the same thing — a date of their own, naturally
 * staggered across the year, that no two members share by design.
 *
 * ON or AFTER `now` counts as this cycle, so somebody who opens the flow on
 * their anniversary is asked about the year that is turning rather than the one
 * after it.
 *
 * 🛑 29 FEBRUARY ROLLS TO 1 MARCH in a common year, because `Date.UTC` carries
 * the overflow. That is deliberate rather than merely tolerated: the alternative
 * — clamping to the 28th — moves the date backwards across a year boundary for
 * a member whose next anniversary is in January, and a cycle date that can move
 * backwards can be stamped twice. Rolling forward is monotonic.
 */
export function lifeCycleEnd(startedAt: Date | null, now: Date): Date | null {
  if (!startedAt) return null;
  // The LONDON day they started on: a start at midnight BST is 23:00 UTC the
  // day before, and its UTC day would end the cycle on the eve of the anniversary.
  const [, m, d] = londonDayKey(startedAt).split("-").map(Number);
  const month = m! - 1;
  const day = d!;
  const thisYear = new Date(Date.UTC(now.getUTCFullYear(), month, day));
  if (thisYear.getTime() >= startOfUtcDay(now).getTime()) return thisYear;
  return new Date(Date.UTC(now.getUTCFullYear() + 1, month, day));
}

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** `cycle_end` is a DATE column — a day, not an instant. One writer, so a row
 *  stamped in London at 23:00 and one stamped at 09:00 agree. */
export function toCycleKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Has this member already confirmed the cycle that is currently open?
 *
 * 🛑 A DATE WINDOW, NOT A KEY MATCH, and the difference is what stops a member
 * being asked twice in one year. Paying pushes `current_period_end` a year
 * forward, so a member who renews INSIDE this journey ends it with a cycle date
 * that no longer equals the one on their row — and a key match would then read
 * "never confirmed" and send them round again. Asking whether the confirmation
 * is newer than the start of the open cycle survives the date moving under it.
 *
 * This is the same idiom `needsStudentCheck` uses in lib/renewal-reminders.ts
 * for "answered for this cycle", and deliberately so: two different answers to
 * "which year is this?" in one wizard is how the two halves start disagreeing.
 */
export function confirmedThisCycle(input: { completedAt: Date | null; cycleEnd: Date | null; now: Date }): boolean {
  if (!input.completedAt) return false;
  if (!input.cycleEnd) return false;
  const cycleStartMs = input.cycleEnd.getTime() - 365 * 86_400_000;
  return input.completedAt.getTime() >= cycleStartMs;
}
