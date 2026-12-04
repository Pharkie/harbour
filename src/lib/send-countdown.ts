/**
 * The undo window on a live bulk send: how long "Send live email" waits before
 * the first message leaves.
 *
 * Client-safe and import-free: `src/admin/**` cannot import `src/services/**`
 * (src/admin/CLAUDE.md), so the settings screen, the settings service and the
 * sender all have to be able to name the same four values without one of them
 * reaching into a database. Hand-copying the list into the radio group is
 * exactly the "never hand-copy an option list" CLAUDE.md forbids.
 *
 * 🛑 THE LIVE VALUE IS THE SETTING, `app_settings.bulk_send_countdown_seconds`,
 * read through `sendCountdownSeconds()` in services/settings.ts and edited at
 * Emails → Email settings. This file holds the OPTIONS, the DEFAULT and the
 * validator; it does not know what is stored.
 */

/**
 * The four the office may choose. A closed list rather than
 * a number field, because the useful distinctions are coarse: off, a moment,
 * long enough to read the confirmation, long enough to fetch somebody. A free
 * text box would invite 47 and 900, and 900 is a send nobody is watching any
 * more.
 */
export const SEND_COUNTDOWN_OPTIONS = [0, 10, 30, 60] as const;

export type SendCountdownSeconds = (typeof SEND_COUNTDOWN_OPTIONS)[number];

/**
 * Thirty seconds (#619). The mistake this catches is the one you see AS you
 * click (the wrong audience, a name spelled wrong in the subject), and an
 * email cannot be recalled. Long enough to read the confirmation and react,
 * short enough that nobody goes to make tea and forgets.
 */
export const DEFAULT_SEND_COUNTDOWN_SECONDS: SendCountdownSeconds = 30;

/**
 * 🛑 ZERO IS "NO COUNTDOWN AT ALL", NOT "A VERY SHORT ONE". The campaign skips
 * `starting` entirely: straight to `sending`, the ring already green, progress
 * in the editor at once, and **no Send now / Cancel window** — with the delay
 * off, the office has given up the undo. See `sendCampaign` in
 * services/campaigns.ts, which is where that branch lives.
 */
export const isCountdownOff = (seconds: number): boolean => seconds === 0;

/** What the radio group says. "Off" rather than "0 seconds": the option is the
 *  absence of the wait, not a wait of no length. */
export const SEND_COUNTDOWN_LABEL: Record<SendCountdownSeconds, string> = {
  0: "Off",
  10: "10 seconds",
  30: "30 seconds",
  60: "60 seconds",
};

/**
 * One of the four, or null for anything else.
 *
 * 🛑 NULL, NOT A NEAREST MATCH. A value that is not on the list did not come
 * from the radio group, so rounding 45 to 30 would honour a request nobody
 * made; both callers treat null as "leave the stored value alone" (the settings
 * write) or "fall back to 30" (the read). A guard that repairs bad input
 * quietly is a guard that hides where the bad input came from.
 */
export function asSendCountdownSeconds(value: unknown): SendCountdownSeconds | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const found = SEND_COUNTDOWN_OPTIONS.find((o) => o === value);
  return found ?? null;
}
