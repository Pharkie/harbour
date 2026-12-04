/**
 * The two numbers that decide how fast a bulk send runs.
 *
 * 🛑 THEY LIVE HERE, NOT IN `services/bulk-send.ts`, BECAUSE TWO PLACES NEED
 * THEM AND ONE OF THEM MUST STAY PURE. `scripts/lib/email-check.ts` reports the
 * pace an operator will get ("paced at 11.2/sec, 5 in flight") and has no client
 * of any kind — that is what lets the whole judgement be tested without a
 * credential or a network call. Importing the sender there would drag in
 * `services/ses.ts`, its module-load env reads and its startup warning.
 *
 * So: the sender owns the behaviour, this file owns the numbers, and the check
 * reports them. Re-typing either one into the check is how a run-book comes to
 * promise a speed the code does not run at.
 */

/**
 * How much of the account's per-second rate a bulk send may use.
 *
 * 🛑 THE OTHER 20% IS NOT SPARE, IT IS THE TRANSACTIONAL MAIL. SES's
 * `MaxSendRate` belongs to the whole ACCOUNT, and receipts, sign-in links and
 * welcome links share it with whatever campaign happens to be in flight. A bulk
 * send entitled to 100% would make a member's password-reset email queue behind
 * a newsletter — or be the message AWS chooses to throttle.
 */
export const BULK_RATE_SHARE = 0.8;

/**
 * How many sends may be in flight at once.
 *
 * Five, because the work is pure I/O — an HTTPS round trip to eu-west-2 — and
 * the box does nothing heavier per message than render a template. Five covers
 * a ~100 ms call at well over the 11/sec that 80% of the current account rate
 * allows, so the LIMITER decides the pace and this only stops latency from
 * deciding it instead. Raising it would not send faster; the bucket would
 * simply hold more workers waiting.
 */
export const BULK_CONCURRENCY = 5;
