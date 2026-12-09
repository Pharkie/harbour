/**
 * What a paused sign-in says, in one place: the password step
 * (`/sign-in?error=rate&wait=<seconds>`) and the code step
 * (`/sign-in/verify?error=rate&wait=<seconds>`) read the same wait the same way.
 * Client-safe: no db, no env.
 */

const MAX_WAIT = 24 * 3600;

/** The wait as the member reads it: "1 minute", "15 minutes", "1 hour" or "N hours".
 *  Rounded UP to a whole minute (and past an hour to a whole hour), never past a day. A non-breaking space joins
 *  the number to its unit so the line cannot break between them. */
export function waitText(seconds: number): string {
  const s = Number.isFinite(seconds) ? Math.min(Math.max(Math.ceil(seconds), 1), MAX_WAIT) : 900;
  const minutes = Math.ceil(s / 60);
  if (minutes >= 60) {
    const hours = Math.ceil(minutes / 60);
    return hours === 1 ? "1\u00a0hour" : `${hours}\u00a0hours`;
  }
  return minutes === 1 ? "1\u00a0minute" : `${minutes}\u00a0minutes`;
}

/** The `wait` query value back to seconds: anything else is fifteen minutes. */
export function waitFromQuery(value: string | null): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), MAX_WAIT) : 900;
}

/** The sentence, without the follow-on the password step adds (a link to reset). */
export const pausedChangeSentence = (seconds: number): string => `For your security, password changes are paused. Try again in ${waitText(seconds)}.`;

export const pausedSentence = (seconds: number): string => `For your security, sign-in is paused. Try again in ${waitText(seconds)}`;
