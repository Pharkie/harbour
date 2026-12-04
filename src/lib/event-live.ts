// Is an event happening right now? Shared by the public listing, event page and
// admin list so the "Live now" tag is derived one way everywhere. Pure (no
// DB/env). When an event has no end time, a 2-hour default window is assumed.

const DEFAULT_DURATION_MS = 2 * 60 * 60 * 1000;

export function isEventLive(startsAt: Date, endsAt: Date | null, now: Date = new Date()): boolean {
  const end = endsAt ?? new Date(startsAt.getTime() + DEFAULT_DURATION_MS);
  return now.getTime() >= startsAt.getTime() && now.getTime() < end.getTime();
}

/**
 * Whether to publish the live attendee count, and what to say.
 *
 * Below the threshold we say "Happening now" with NO number: at 1 that's just the
 * host, and a quiet session shouldn't be advertised as such on the public homepage.
 * At or above it, the number is a genuine draw.
 *
 * A count is also only trusted while it's FRESH. It's maintained by incrementing on
 * join / decrementing on leave, so a dropped webhook could otherwise strand a stale
 * number on the homepage — if we haven't heard from Zoom recently, fall back to the
 * numberless phrasing rather than lying.
 */
export const LIVE_COUNT_THRESHOLD = 10;
const LIVE_COUNT_STALE_MS = 20 * 60 * 1000;

export function liveAttendanceLabel(participants: number | null, updatedAt: Date | null, now: Date = new Date()): string | null {
  if (participants == null || participants < LIVE_COUNT_THRESHOLD) return null;
  if (!updatedAt || now.getTime() - updatedAt.getTime() > LIVE_COUNT_STALE_MS) return null;
  return `${participants} people attending`;
}
