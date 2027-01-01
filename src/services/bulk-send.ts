import { BULK_CONCURRENCY, BULK_RATE_SHARE } from "../lib/bulk-send-limits.js";
import { surelyNotSent } from "./email.js";
import { isSesConfigured, sesSendRate, type SesFailure } from "./ses.js";

/**
 * The one way Harbour sends mail to a LIST: rate-limited at the account's real
 * rate, a few calls in flight, retrying the failures worth retrying, and
 * durable at every step. Both bulk callers use it: `drainCampaign`
 * (services/campaigns.ts) and `deliverEventEmail` (services/event-reminders.ts).
 *
 * 🛑 The limiter admits sends against the CLOCK, and several calls are in
 * flight. A serial loop with a fixed sleep never reaches its rate: the ~100 ms
 * round trip to eu-west-2 is added to every gap it chooses.
 *
 * 🛑 A throttle, or a fault that certainly sent nothing (`surelyNotSent`), is
 * retried with backoff; a rejection is not, and nor is a send SES did not
 * answer for, which may have arrived. A throttle recorded as `failed` is a
 * member who never gets the email.
 *
 * 🛑 EACH ITEM IS CLAIMED BEFORE IT IS SENT (`claim`), so a second run over the
 * same list, whether a pg-boss retry, a job re-run after it expired, or a
 * restart mid-send, passes over everyone the first run reached. The cost is the
 * other way round: an item claimed when the process died mid-call is not sent
 * again. A member who might have missed one email beats every member getting
 * two.
 *
 * 🛑 A THROW STOPS THE WHOLE RUN. A caller's callback that throws (a database
 * fault writing a row) stops every worker taking another item; the ones already
 * sending finish and record, and only then does `bulkSend` rethrow. Otherwise
 * the other workers would go on sending from their copy of the list while
 * pg-boss retried the job beside them.
 *
 * Rows are settled one at a time, as each send returns, so a crash mid-send
 * leaves the remainder unclaimed and the pg-boss retry finishes them. There is
 * no second queue, no batch commit and no in-memory backlog a restart would
 * lose.
 */

// ── The numbers, and why ─────────────────────────────────────────────────────
//
// `BULK_RATE_SHARE` and `BULK_CONCURRENCY` are in lib/ because `email:check`
// reports them and must stay free of any client — see the file's own comment.

export { BULK_CONCURRENCY, BULK_RATE_SHARE } from "../lib/bulk-send-limits.js";

/** Attempts per recipient, the first included. Five attempts spans ~31 s of
 *  backoff, which outlasts the throttling AWS actually applies. */
export const BULK_MAX_ATTEMPTS = 5;

/** Unanswered sends in a row after which mail to many stops for now. */
export const UNANSWERED_STOP = 3;

/** 1s → 2s → 4s → 8s between the five attempts, before jitter. */
const BACKOFF_BASE_MS = 1000;

/** How long a throttle stops the bucket dead, on top of the sender's own
 *  backoff. The bucket is shared, so this slows every worker at once — which is
 *  the correct response to "the ACCOUNT is going too fast". */
const THROTTLE_PENALTY_MS = 1000;

/** What a send run falls back to when the account's rate cannot be read.
 *  Conservative on purpose: a failed lookup is never a licence to guess high. */
const FALLBACK_RATE_PER_SEC = 1;

// ── The limiter ──────────────────────────────────────────────────────────────

export type Clock = { now: () => number; sleep: (ms: number) => Promise<void> };

const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * A token bucket holding ONE token, so it spaces admissions at `1/rate`
 * rather than letting a burst through.
 *
 * 🛑 CAPACITY IS 1 ON PURPOSE. A bucket that banks a second's worth of tokens
 * lets `rate` sends go at once and then keeps refilling, which puts up to twice
 * the rate into the first rolling second: precisely the burst that earns the
 * throttle this exists to avoid. With one token the guarantee is simple and
 * testable: no two admissions closer together than `1000/rate` ms, whatever the
 * callers are doing.
 *
 * It measures against the CLOCK, not against its own sleeps: time spent inside
 * a send counts towards the next admission instead of being added to it.
 */
export class RateLimiter {
  private tokens = 1;
  private last: number;
  private holdUntil = 0;
  /** Serialises `take()` so two workers cannot spend the same token. */
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly ratePerSec: number,
    private readonly clock: Clock = realClock,
  ) {
    this.last = clock.now();
  }

  /** Resolve when the caller may send. */
  take(): Promise<void> {
    const next = this.tail.then(() => this.admit());
    // Swallow on the chain only — the caller still sees its own rejection.
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async admit(): Promise<void> {
    for (;;) {
      const t = this.clock.now();
      if (t < this.holdUntil) {
        await this.clock.sleep(this.holdUntil - t);
        continue;
      }
      this.tokens = Math.min(1, this.tokens + ((t - this.last) / 1000) * this.ratePerSec);
      this.last = t;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.clock.sleep(Math.max(1, Math.ceil(((1 - this.tokens) / this.ratePerSec) * 1000)));
    }
  }

  /** AWS said we are going too fast: empty the bucket and hold everyone off. */
  penalise(ms: number = THROTTLE_PENALTY_MS): void {
    this.tokens = 0;
    this.holdUntil = Math.max(this.holdUntil, this.clock.now() + ms);
  }
}

// ── The sender ───────────────────────────────────────────────────────────────

/** What one attempt at one item came back with. `not_configured` is SES being
 *  dormant — nothing was attempted, so the item is left alone. */
export type SendAttempt = { ok: true; messageId: string; withheld?: true } | { ok: false; reason: SesFailure; detail?: string; neverLeft?: true };

export type BulkSendOptions<T> = {
  /**
   * Claim one item, once, immediately before its first attempt: true means
   * this run has it, false that an earlier or concurrent run already does, and
   * the item is passed over untouched (`alreadyClaimed`). Atomic in the
   * database (a conditional UPDATE, or an INSERT on a unique key), never a
   * read followed by a write.
   *
   * Asked after the pause/cancel check, so a stopped run never holds a claim
   * on an item it did not send. A caller whose claim marks the row releases it
   * in `onSkipped` and `onFailed`.
   */
  claim?: (item: T) => Promise<boolean>;
  /** Try to send one item. Called once per attempt. */
  send: (item: T) => Promise<SendAttempt>;
  /** Record a success — awaited before this worker takes another item, so the
   *  row is durable before anything else happens to it.
   *
   *  Optional because a caller whose claim IS the record has nothing to add
   *  here: `deliverEventEmail`, whose comms row is the claim, kept on a send
   *  and taken back on a skip or a failure.
   *
   *  `withheld`: the send's own flag (sendSes under EMAIL_ONLY_TO), never
   *  inferred from an empty message id, which SES can return for a real send. */
  onSent?: (item: T, messageId: string, withheld: boolean) => Promise<void>;
  /** Record a permanent failure, with the reason. `unconfirmed`: SES did not
   *  answer, so the message may have arrived. It is never tried again, and a
   *  claim on it is kept. */
  onFailed?: (item: T, reason: SesFailure, detail: string | undefined, unconfirmed: boolean) => Promise<void>;
  /** The item was skipped because email is dormant (`not_configured`): nothing
   *  was attempted. For a caller whose claim marked the row, to put it back. */
  onSkipped?: (item: T) => Promise<void>;
  /**
   * Asked before EACH dispatch: may this run keep going?
   *
   * `"pause"` and `"cancel"` both stop new messages being dispatched; the ones
   * already in flight finish, because abandoning a send mid-request is how a
   * member gets an email that Harbour has no record of sending. Whatever has
   * not been dispatched is left untouched by this module — the caller decides
   * what an un-dispatched item means (a paused campaign leaves its rows
   * `queued`; a cancelled one settles them `cancelled`), and `BulkSendReport`
   * says which of the two stopped it.
   *
   * Omitted → the run always continues. Event reminders omit it.
   */
  shouldContinue?: () => Promise<"go" | "pause" | "cancel">;
  /** Identifies this run while it is live, so `runningRate()` can answer "how
   *  fast is that send going?" for the office's widget. A campaign id. */
  key?: string;
  /** Override the account's rate. Tests pass this; production does not. */
  ratePerSec?: number;
  concurrency?: number;
  /** A send a job can take up later: stop once this many in a row were not
   *  taken (unanswered, or certainly not sent for no fault of the address), and
   *  hand back what was not sent (`unreached`). One certainly not sent is then
   *  skipped (`onSkipped`), not failed. Omitted: carry on. */
  stopAfterUnanswered?: number;
  clock?: Clock;
  /** 0..1, multiplied into the backoff. Deterministic in tests. */
  jitter?: () => number;
};

export type BulkSendReport<T = unknown> = {
  sent: number;
  failed: number;
  /** Left untouched because SES is dormant — still `queued`, deliberately. */
  skipped: number;
  /** Passed over because `claim` said another run already has it. */
  alreadyClaimed: number;
  /** The rate the run was admitted at, for the caller's log. */
  ratePerSec: number;
  /** Why the run ended. `"done"` means every item was settled; the other two
   *  mean `shouldContinue` stopped it and items remain undispatched. */
  stoppedBy: "done" | "pause" | "cancel" | "unanswered";
  /** Items never dispatched, because the run was stopped. */
  remaining: number;
  /** With `stopAfterUnanswered`: those certainly not sent to, for a later try. */
  unreached: T[];
};

/**
 * The rate a bulk send may use: 80% of what the account allows, floor 1/sec.
 * Read ONCE per run — it is a network round trip, and per message it would cost
 * more than the send it paces.
 */
export async function bulkRatePerSec(): Promise<number> {
  if (!isSesConfigured()) return FALLBACK_RATE_PER_SEC;
  const rate = await sesSendRate().catch(() => null);
  if (rate === null) {
    logRateFallbackOnce();
    return FALLBACK_RATE_PER_SEC;
  }
  return Math.max(FALLBACK_RATE_PER_SEC, rate * BULK_RATE_SHARE);
}

let rateFallbackLogged = false;
function logRateFallbackOnce(): void {
  if (rateFallbackLogged) return;
  rateFallbackLogged = true;
  console.warn("SES send rate could not be read — bulk sends will run at 1/sec. Slow, but never throttled.");
}

/** Exported for tests, which need each case to start from a clean slate. */
export function resetRateFallbackLog(): void {
  rateFallbackLogged = false;
}

/**
 * The rate each live run is admitting at, while it is live.
 *
 * 🛑 IN-PROCESS AND DELIBERATELY NOT PERSISTED. It answers "how fast is this
 * going right now", which is only ever true of the process doing the sending —
 * a number in a table would go on claiming 11/sec after the box that was
 * sending had restarted. A caller that gets `null` has learned something real:
 * no drain is running here.
 */
const liveRuns = new Map<string, number>();

/** Messages a second the named run is admitting at, or null if it is not
 *  running in this process. */
export function runningRate(key: string): number | null {
  return liveRuns.get(key) ?? null;
}

/** How long a `shouldContinue` verdict is reused before asking again. */
export const CONTROL_CACHE_MS = 250;

/**
 * `shouldContinue`, asked at most once every `CONTROL_CACHE_MS`.
 *
 * The callback is a database read and the question is asked before every single
 * message, so at 11/sec across five workers it would be tens of extra queries a
 * second to answer a question whose answer changes at human speed. A quarter of
 * a second is far below the time it takes an operator to notice their own
 * click, and far above the send rate.
 *
 * 🛑 A NON-"go" VERDICT IS NEVER CACHED FORWARD — it is returned and the run
 * ends, so there is no window in which a stale "go" outlives a pause.
 */
function cachedControl(ask: () => Promise<"go" | "pause" | "cancel">, clock: Clock): () => Promise<"go" | "pause" | "cancel"> {
  let until = -Infinity;
  let inFlight: Promise<"go" | "pause" | "cancel"> | null = null;
  return async () => {
    if (clock.now() < until) return "go";
    // One read shared by every worker that arrives while it is outstanding.
    inFlight ??= ask().finally(() => {
      inFlight = null;
    });
    const verdict = await inFlight;
    if (verdict === "go") until = clock.now() + CONTROL_CACHE_MS;
    return verdict;
  };
}

/**
 * Work `items` through `send`, admitting each through the limiter, retrying
 * what certainly did not leave with backoff, and recording each outcome as it
 * happens.
 *
 * Returns when every item has been settled or skipped — or when
 * `shouldContinue` stops it, in which case `stoppedBy` says which control did
 * and `remaining` says how many were never dispatched. It never throws for a
 * send failure: a failure is an outcome, recorded through `onFailed`. It throws
 * the first error a caller's callback throws, once every worker has stopped.
 */
export async function bulkSend<T>(items: readonly T[], opts: BulkSendOptions<T>): Promise<BulkSendReport<T>> {
  const ratePerSec = opts.ratePerSec ?? (await bulkRatePerSec());
  const report: BulkSendReport<T> = { unreached: [], sent: 0, failed: 0, skipped: 0, alreadyClaimed: 0, ratePerSec, stoppedBy: "done", remaining: 0 };
  if (items.length === 0) return report;

  const clock = opts.clock ?? realClock;
  const jitter = opts.jitter ?? Math.random;
  const limiter = new RateLimiter(ratePerSec, clock);
  const control = opts.shouldContinue ? cachedControl(opts.shouldContinue, clock) : null;

  let cursor = 0;
  /** Set once, by whichever worker saw the stop first. */
  let stop: "pause" | "cancel" | "unanswered" | null = null;
  let unanswered = 0;
  /** The first error a caller's callback threw. Every worker stops taking items
   *  once it is set; it is rethrown after they have all finished. */
  // `as`, so the compiler does not narrow it to `null` for good: it is set
  // inside the workers.
  let crashed = null as { error: unknown } | null;

  const worker = async (): Promise<void> => {
    try {
      await work();
    } catch (error) {
      crashed ??= { error };
    }
  };

  /** The next item this run can claim, or undefined when the list is done or
   *  the run has crashed. One already claimed elsewhere costs no token: the
   *  token the worker holds is spent on the item actually sent. */
  const takeClaimed = async (): Promise<T | undefined> => {
    for (;;) {
      if (crashed) return undefined;
      const next = items[cursor++];
      if (next === undefined) return undefined;
      if (!opts.claim || (await opts.claim(next))) return next;
      report.alreadyClaimed++;
    }
  };

  const work = async (): Promise<void> => {
    for (;;) {
      if (stop || crashed) return;
      // 🛑 THE TOKEN FIRST, THEN THE CONTROL, THEN THE ITEM: the order is the
      // behaviour. Asking before waiting for a token lets five workers each
      // answer "go", claim five items and only then queue behind the limiter,
      // so a pause a moment later finds every remaining message already
      // spoken for. Waiting first means a worker holds nothing while it waits,
      // and asks at the instant it is about to send.
      //
      // Taking the item after the check also means an un-dispatched item stays
      // un-dispatched: `cursor` has no put-back, so an item taken and then
      // abandoned would be counted as handled and never sent to. The `claim`
      // comes after the check for the same reason: a stopped run holds no claim.
      await limiter.take();
      if (crashed) return;
      if (control) {
        const verdict = await control();
        if (verdict !== "go") {
          stop = verdict;
          return;
        }
      }
      // The run may have given up on SES while this worker waited.
      if (stop) return;
      const item = await takeClaimed();
      if (item === undefined) return;

      let last: { reason: SesFailure; detail?: string; unconfirmed: boolean } | null = null;
      for (let attempt = 1; attempt <= BULK_MAX_ATTEMPTS; attempt++) {
        // The first attempt already holds a token, taken above; a RETRY is a
        // second message on the wire and needs its own.
        if (attempt > 1) await limiter.take();
        const res = await opts.send(item);
        if (res.ok) {
          await opts.onSent?.(item, res.messageId, res.withheld === true);
          report.sent++;
          last = null;
          break;
        }
        // Dormant: nothing was attempted, so there is nothing to retry and
        // nothing to record. The row stays queued for the re-drain, its claim
        // released by `onSkipped`.
        if (res.reason === "not_configured") {
          await opts.onSkipped?.(item);
          report.skipped++;
          last = null;
          break;
        }
        const unconfirmed = !surelyNotSent({ ok: false, reason: "error", cause: res.reason, detail: res.detail, ...(res.neverLeft ? { neverLeft: true as const } : {}) });
        last = { reason: res.reason, unconfirmed, ...(res.detail !== undefined ? { detail: res.detail } : {}) };
        // SES may have accepted it: a second try could be a second copy.
        if (unconfirmed) break;
        // SES read the message and refused it. The same message will be refused
        // again; retrying only delays telling the operator.
        if (res.reason === "rejected") break;
        if (res.reason === "throttled") limiter.penalise();
        if (attempt < BULK_MAX_ATTEMPTS) {
          // Jittered so that five workers throttled by the same burst do not
          // all come back at the same instant and cause the next one.
          await clock.sleep(Math.round(BACKOFF_BASE_MS * 2 ** (attempt - 1) * (0.5 + jitter() * 0.5)));
        }
      }

      // A refusal of this address, by SES or the list, says nothing about the
      // next one; a 403 is the account's.
      const held = !!opts.stopAfterUnanswered && !!last && !last.unconfirmed && (last.reason !== "rejected" || !!last.detail?.startsWith("SES 403"));
      if (!last) unanswered = 0;
      else if (held || last.unconfirmed) unanswered++;
      if (opts.stopAfterUnanswered && unanswered >= opts.stopAfterUnanswered) stop ??= "unanswered";
      if (held) {
        await opts.onSkipped?.(item);
        report.unreached.push(item);
      } else if (last) {
        await opts.onFailed?.(item, last.reason, last.detail, last.unconfirmed);
        report.failed++;
      }
    }
  };

  if (opts.key) liveRuns.set(opts.key, ratePerSec);
  try {
    // `worker` never rejects: a throw is caught into `crashed`, so this waits
    // for EVERY worker to finish its in-flight item before the error goes up.
    await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? BULK_CONCURRENCY, items.length) }, worker));
  } finally {
    // In a `finally` so nothing can leave the widget reporting a send that is
    // no longer running.
    if (opts.key) liveRuns.delete(opts.key);
  }
  if (crashed) throw crashed.error;
  if (stop) {
    report.stoppedBy = stop;
    // Everything from the cursor on, plus nothing else: a worker that stopped
    // had not taken an item, and every item it HAD taken is settled by the time
    // `Promise.all` resolves.
    report.remaining = Math.max(0, items.length - Math.min(cursor, items.length));
    if (stop === "unanswered") report.unreached.push(...items.slice(Math.min(cursor, items.length)));
  }
  return report;
}
