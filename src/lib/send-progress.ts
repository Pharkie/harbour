/**
 * What a live bulk send looks like from outside, and every word the office reads
 * about one.
 *
 * 🛑 CLIENT-SAFE, AND THAT IS THE POINT. `src/admin/**` cannot import
 * `src/services/**` (src/admin/CLAUDE.md), and the header ring, the campaign
 * editor's status area and `services/campaigns.ts` all have to agree about the
 * same six statuses — which controls each one offers, what the one-line summary
 * says, how long is left. A second copy of that mapping is how a Pause button
 * comes to be offered on a send that has already finished. So the type and the
 * derivations live here and the service re-exports the type.
 */

/** One send the office might be watching — the shape of `GET /api/campaigns/active`.
 *  Re-exported by `services/campaigns.ts`, which is what produces it. */
export type ActiveSend = {
  id: string;
  subject: string;
  status: SendStatus;
  /** Recipient rows on the campaign — the denominator. */
  total: number;
  /** Dispatched: everything that has left, whatever SES has said about it since. */
  sent: number;
  failed: number;
  queued: number;
  cancelled: number;
  startedAt: string | null;
  /** When the countdown fires, while `status = "starting"`. Null in every other state. */
  sendsAt: string | null;
  /** Messages a second the sender is admitting at right now, or null when no
   *  drain is running in the process that answered. */
  ratePerSec: number | null;
};

export type SendStatus = "starting" | "sending" | "paused" | "cancelled" | "sent" | "failed";

/** Still moving, or about to: the ring is live and the poll is fast. */
export const IS_LIVE: Record<SendStatus, boolean> = {
  starting: true,
  sending: true,
  paused: true,
  cancelled: false,
  sent: false,
  failed: false,
};

export const isLive = (s: ActiveSend): boolean => IS_LIVE[s.status];

/**
 * Which controls the popover offers, by status.
 *
 * 🛑 THE TWO CANCELS ARE DIFFERENT ACTS AND ARE NAMED DIFFERENTLY. Cancelling
 * during the countdown is an UNDO — nothing has been dispatched, and the
 * campaign goes back to a draft to be fixed and sent again (services/campaigns.ts,
 * `cancelCampaign`). Cancelling a send in progress stops it for good and settles
 * the rest as `cancelled`. One button labelled "Cancel" for both would promise
 * the undo and perform the amputation.
 *
 * Pause is offered only while `sending`, because `pauseCampaign` claims the row
 * with `status = 'sending'` in the WHERE and refuses anything else — a Pause on
 * a countdown would be a button whose only outcome is an error message.
 */
export type SendControls = {
  /** Skip the rest of the countdown. */
  sendNow: boolean;
  /** Undo during the countdown: back to drafts, nothing sent. */
  cancelBeforeSending: boolean;
  pause: boolean;
  resume: boolean;
  /** Stop for good, settling the still-queued rows as cancelled. */
  cancelRest: boolean;
};

const NO_CONTROLS: SendControls = { sendNow: false, cancelBeforeSending: false, pause: false, resume: false, cancelRest: false };

export function sendControls(status: SendStatus): SendControls {
  switch (status) {
    case "starting":
      return { ...NO_CONTROLS, sendNow: true, cancelBeforeSending: true };
    case "sending":
      return { ...NO_CONTROLS, pause: true };
    case "paused":
      return { ...NO_CONTROLS, resume: true, cancelRest: true };
    // Finished. A send that has stopped has nothing to offer but its result.
    case "sent":
    case "failed":
    case "cancelled":
      return NO_CONTROLS;
  }
}

/** Whole seconds until `sendsAt`, floored at 0. Null when there is no countdown
 *  to run (every status but `starting`, or a row with no `sendsAt`). */
export function countdownSeconds(send: Pick<ActiveSend, "status" | "sendsAt">, nowMs: number): number | null {
  if (send.status !== "starting" || !send.sendsAt) return null;
  const at = Date.parse(send.sendsAt);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

/**
 * How much of the ring is drawn, 0–1.
 *
 * 🛑 BOTH STATES FILL CLOCKWISE. A draining ring reads as nothing happening,
 * or as a fault; a filling one reads as a timer running, and somebody who
 * assumes the send is already under way is about to be right. The two states
 * are told apart by COLOUR, which is the ring component's business: grey
 * while it counts down, green while it sends, amber while paused.
 *
 * 🛑 THE COUNTDOWN'S LENGTH IS MEASURED, NOT ASSUMED: the wait is a setting
 * (0/10/30/60). `startedAt` is `campaigns.sent_at`, stamped in the SAME
 * `UPDATE` as `sends_at` (services/campaigns.ts `sendCampaign`), so the gap
 * between them IS the wait the office chose, and stays right if an option is
 * added.
 *
 * `countdownMs` remains as an override for the tests that assert the arc
 * directly; it is a FALLBACK, used only when the two timestamps cannot answer
 * (a null `startedAt`, an unparseable date, or the two stamped in the same
 * millisecond).
 */
export function ringFraction(send: ActiveSend, nowMs: number, countdownMs = 30_000): number {
  if (send.status === "starting") {
    const left = countdownSeconds(send, nowMs);
    if (left === null) return 0;
    return clamp01(1 - (left * 1000) / (countdownSpanMs(send) ?? countdownMs));
  }
  return progressFraction(send);
}

/** How long this send's countdown was set to run, in ms — `sendsAt - startedAt`.
 *  Null when either timestamp is missing or the span is not a positive number. */
function countdownSpanMs(send: Pick<ActiveSend, "startedAt" | "sendsAt">): number | null {
  if (!send.startedAt || !send.sendsAt) return null;
  const span = Date.parse(send.sendsAt) - Date.parse(send.startedAt);
  return Number.isFinite(span) && span > 0 ? span : null;
}

/** Settled ÷ total — everything that is no longer waiting, so a cancelled or
 *  failed row still moves the ring rather than leaving it stuck short of the end. */
export function progressFraction(send: ActiveSend): number {
  if (send.total <= 0) return send.status === "sent" ? 1 : 0;
  return clamp01((send.total - send.queued) / send.total);
}

const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);

/**
 * How long the rest will take: what is still queued, at the rate the sender is
 * admitting right now.
 *
 * Null when the rate is unknown — `ratePerSec` is null unless a drain is running
 * in the process that answered (paused, finished, or another box), and inventing
 * a number from the average so far would tell the office "about 20 seconds left"
 * about a send that is paused and will never finish on its own.
 */
export function secondsLeft(send: Pick<ActiveSend, "queued" | "ratePerSec">): number | null {
  if (!send.ratePerSec || send.ratePerSec <= 0) return null;
  if (send.queued <= 0) return 0;
  return Math.ceil(send.queued / send.ratePerSec);
}

/** "about 25 seconds left" · "about 2 minutes left" · "a few seconds left".
 *  Rounded on purpose: this is a reassurance that the wait is short, not a clock. */
export function formatTimeLeft(seconds: number): string {
  if (seconds <= 5) return "a few seconds left";
  if (seconds < 90) return `about ${Math.round(seconds / 5) * 5} seconds left`;
  const mins = Math.round(seconds / 60);
  return `about ${mins} ${mins === 1 ? "minute" : "minutes"} left`;
}

/** "11 a second" — the pace, in the office's words rather than "11/s". */
export function formatRate(ratePerSec: number): string {
  const r = ratePerSec >= 10 ? Math.round(ratePerSec) : Math.round(ratePerSec * 10) / 10;
  return `${r} a second`;
}

/**
 * The one line under the subject.
 *
 * `412 of 680 sent · 11 a second · about 25 seconds left` while it runs;
 * `Sending in 23 s` during the countdown; the result once it has stopped. Parts
 * that are not known are left out rather than guessed — a middle dot with
 * nothing after it is worse than a shorter line.
 */
export function sendSummary(send: ActiveSend, nowMs: number): string {
  const left = countdownSeconds(send, nowMs);
  if (left !== null) return `Sending in ${left} s`;
  if (send.status === "sent" || send.status === "failed" || send.status === "cancelled") return finishedSummary(send);

  const parts = [`${send.sent.toLocaleString("en-GB")} of ${send.total.toLocaleString("en-GB")} sent`];
  if (send.status === "paused") {
    parts.push(`paused with ${send.queued.toLocaleString("en-GB")} to go`);
    return parts.join(" · ");
  }
  if (send.ratePerSec) parts.push(formatRate(send.ratePerSec));
  const secs = secondsLeft(send);
  if (secs !== null && secs > 0) parts.push(formatTimeLeft(secs));
  return parts.join(" · ");
}

/**
 * What a finished send says, for the minute it stays on screen.
 *
 * 🛑 A CANCELLED SEND REPORTS BOTH NUMBERS. "412 sent, 268 not sent" is what
 * happened; "Cancelled" on its own leaves the office to guess whether anyone
 * got it, which is the one thing they need to know.
 */
export function finishedSummary(send: ActiveSend): string {
  switch (send.status) {
    case "sent":
      return `Sent to ${send.sent.toLocaleString("en-GB")}`;
    case "cancelled":
      // Cancelled during the countdown: nothing was dispatched and the campaign
      // is a draft again. `cancelCampaign` deletes the recipient rows in that
      // case, so a zero total is exactly how the undo looks from here.
      if (send.sent === 0 && send.total === 0) return "Not sent — back in drafts";
      return `Stopped — ${send.sent.toLocaleString("en-GB")} sent, ${send.cancelled.toLocaleString("en-GB")} not sent`;
    case "failed":
      return send.sent > 0 ? `${send.sent.toLocaleString("en-GB")} sent, ${send.failed.toLocaleString("en-GB")} failed` : "Nothing sent — the send failed";
    default:
      return "";
  }
}

/** The ring's accessible name — the whole state in one phrase, because a screen
 *  reader gets no arc. */
export function ringLabel(sends: ActiveSend[], nowMs: number): string {
  if (sends.length === 0) return "Email sending";
  if (sends.length > 1) return `${sends.length} email sends — open for progress`;
  const s = sends[0]!;
  return `${s.subject}: ${sendSummary(s, nowMs)} — open for progress`;
}

// 🛑 THERE IS NO HELPER TEXT ON THIS WIDGET. `sendSummary` prints the rate
// and the time left, which says the wait is known and short; the pace (80% of
// the account's SES allowance) is in docs/email-crm.md.
// docs/copy-style.md: if a control needs a sentence under it, fix the control.

/** How often to ask `/api/campaigns/active`, in ms. Cheap when nothing is
 *  running — one grouped query — but not free, so it drops to a slow poll that
 *  exists only so a send started in another tab appears here. */
export const POLL_ACTIVE_MS = 2_000;
export const POLL_IDLE_MS = 30_000;
