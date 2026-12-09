/**
 * What a paused sign-in says, in one place: the password step
 * (`/sign-in?error=rate&wait=<seconds>`) and the code step
 * (`/sign-in/verify?error=rate&wait=<seconds>`) read the same wait the same way.
 * Client-safe: no db, no env.
 */

const MAX_WAIT = 3600;

/** The wait as the member reads it: "1 minute", "15 minutes" or "1 hour".
 *  Rounded UP to a whole minute, never past an hour. A non-breaking space joins
 *  the number to its unit so the line cannot break between them. */
export function waitText(seconds: number): string {
  const s = Number.isFinite(seconds) ? Math.min(Math.max(Math.ceil(seconds), 1), MAX_WAIT) : 900;
  const minutes = Math.ceil(s / 60);
  if (minutes >= 60) return "1\u00a0hour";
  return minutes === 1 ? "1\u00a0minute" : `${minutes}\u00a0minutes`;
}

/** The `wait` query value back to seconds: anything else is the longest lane the
 *  password step keeps short of an hour, fifteen minutes. */
export function waitFromQuery(value: string | null): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), MAX_WAIT) : 900;
}

/** The sentence, without the follow-on the password step adds (a link to reset). */
export const pausedSentence = (seconds: number): string => `For your security, sign-in is paused. Try again in ${waitText(seconds)}`;
