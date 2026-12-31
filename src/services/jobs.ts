import { PgBoss } from "pg-boss";

import { resolveDatabaseUrl } from "../db/client.js";
import { env } from "../lib/env.js";
import { moduleOn } from "../lib/modules.js";
import { FEEDBACK_RUN_UTC } from "../lib/event-feedback.js";
import { dailyCron, HOUSEKEEPING_UTC } from "../lib/scheduled-emails.js";
import type { DoiTarget } from "./doi.js";
import type { ScheduledEmailKind } from "./scheduled-emails.js";

// Background jobs (pg-boss, the tech-design's chosen runner — this is its first
// use). Runs IN-PROCESS in the Bun/Astro server (no separate worker container),
// backed by its own `pgboss` schema in the same Postgres. Durable: a scheduled
// job persists in PG, so it fires after a restart as long as the worker is up
// (the middleware ensures the boss is started in production — see src/middleware).

const CAMPAIGN_SEND_QUEUE = "campaign-send"; // a SCHEDULED campaign falling due
const CAMPAIGN_DRAIN_QUEUE = "campaign-drain"; // working a campaign's queued recipients through SES
type CampaignSendData = { campaignId: string; scheduledAtMs: number };
type CampaignDrainData = { campaignId: string; attempt?: number };

// DOI deposit to Crossref — one job per article (or per issue's own DOI) so a
// single failure retries in isolation. Publishing an issue and the cut-over mass
// re-deposit (hundreds of articles, newsite URLs) run through these: durable
// across restarts, retried with backoff, and paced by the single worker so we
// don't hammer Crossref. Dormant until depositor creds.
const DOI_DEPOSIT_QUEUE = "doi-deposit";
const DOI_CHECK_QUEUE = "doi-status-check";
type DoiJobData = { articleId?: string; issueId?: string; byMemberId: string; attempt?: number };
const doiTarget = (d: DoiJobData): DoiTarget => (d.issueId ? { issueId: d.issueId } : { articleId: d.articleId ?? "" });

// The first RECURRING job (a cron, not event-triggered): daily tidy of abandoned-
// cart joins. The service self-gates on Stripe being live, so the cron fires
// harmlessly (and acts the moment Stripe creds are set — no deploy).
const PENDING_EXPIRY_QUEUE = "pending-join-expiry";

// Daily backstop for the 30-minute hold on a paid event place: gives back the
// places of an unpaid checkout whose `checkout.session.expired` never arrived
// (services/event-seat-hold.ts). Self-gates on Stripe being live, like the join
// tidy above, and asks Stripe about every booking before it releases one.
const SEAT_HOLD_SWEEP_QUEUE = "event-seat-hold-sweep";

// Daily: an event that has started takes everybody off its waiting list
// (services/event-waiting-list.ts). Nothing reads those rows after the start;
// this is keeping them no longer than they are useful.
const WAITING_LIST_SWEEP_QUEUE = "event-waiting-list-sweep";

// Daily renewal reminders — membership, the saved card, UKCP registration, and
// the annual check for a membership nobody bills (docs/renewal-reminders.md).
// The service self-gates on email being live, so this fires harmlessly until the
// SES keys are set (and starts reminding the moment they are — no deploy).
const RENEWAL_REMINDERS_QUEUE = "renewal-reminders";
const WELCOME_REMINDERS_QUEUE = "welcome-reminders";

// Daily, the feedback email to the people who came to an event that ended the
// day (or days) before, the one reminder before it closes, and the report to
// its organisers after (services/event-feedback.ts). Each sends once.
const EVENT_FEEDBACK_QUEUE = "event-feedback";

// 🛑 WHAT AN UNATTENDED SENDER'S JOB RETURNS, and pg-boss keeps it as the
// job's `output`: the renewal reminders' and the lapse notices' one-line
// summary, which otherwise lives only in the container's log, and the next
// release's recreate deletes that. Counts only: no member's name goes into
// pgboss.job.
type SendJobOutput = { summary: string };

// One scheduled email falling due (services/scheduled-emails.ts), on its kind's
// own queue, named after the kind. The job carries the send time it was queued
// for, so a stale one (the anchor moved, or the row went) no-ops. The queue
// names and the data's id key are what the jobs already waiting in pg-boss
// carry, so they stay as they are: an event reminder's id is `reminderId`, a
// call's `callId`.
const SCHEDULED_EMAIL_KINDS: readonly ScheduledEmailKind[] = ["journal-call", "conference-call", "event-reminder"];
type ScheduledEmailData = { callId?: string; reminderId?: string; sendAtMs: number } & ReminderTry;
/** Which go at a reminder SES stopped this is, and how many went before it. */
export type ReminderTry = { attempt?: number; sentBefore?: number };

// Once a day, the things that need doing about once a year: the net under the
// call emails (re-runs an unsent one whose moment has passed, which also sends
// a conference's held email once its call opens), and deleting journal archives
// and issue builds past their seven days. The time is a constant the call
// screens read, to say which morning a late email goes.
const HOUSEKEEPING_QUEUE = "daily-housekeeping";
// The four daily jobs it replaced. Their schedules persist in pg-boss, so they
// are removed at start; the previous app version schedules them again at its
// own start, and works them, so a rollback still has its nets.
// The four daily jobs the housekeeping run replaced, and the stale-job submit that went with the holds (17 Nov).
const RETIRED_SCHEDULES = [...["journal-call-sweep", "conference-call-sweep", "journal-archive-sweep", "journal-issue-build-sweep"], "api-key-job-submit"];

// Zoom attendance reconciliation after a meeting ends. Delayed, because Zoom's
// participant report lags a few minutes behind the meeting; and retried, because
// that lag is not guaranteed. See docs/zoom-integration.md.
const ZOOM_ATTENDANCE_QUEUE = "zoom-attendance";
type ZoomAttendanceData = { eventId: string; occurrenceUuid?: string };

// Nightly Mailchimp projection. Self-gates on the extension being enabled AND
// configured, so it's safe to schedule unconditionally — switching the add-on off
// in the admin stops the work without touching the schedule.
const MAILCHIMP_SYNC_QUEUE = "mailchimp-sync";
// An opt-out Mailchimp may not have taken (services/mailchimp-sync.ts
// `retryMailchimpArchive`). The address is in the job, so a finished one is
// deleted after an hour.
const MAILCHIMP_ARCHIVE_QUEUE = "mailchimp-archive";
type MailchimpArchiveData = { email: string };

// Monthly auto-archive: file away memberships that lapsed longer ago than the
// configured period (design Rev B §29). Deliberately conservative — it refuses
// anything without an end date and COUNTS what it refused. Sends no email.
const AUTO_ARCHIVE_QUEUE = "auto-archive";

// Daily lapse sweep: mark memberships lapsed once their end date is more than
// the configured grace past. SELF-GATES on Stripe being configured, so it is
// safe to schedule unconditionally — while billing is dormant nothing renews,
// and lapsing everyone whose date passed would say they left when the Society
// simply cannot take their money yet. See services/lapse-memberships.ts.
const LAPSE_QUEUE = "lapse-memberships";
const MERGE_MANDATE_QUEUE = "merge-mandate-sweep";

// Membership history. `memberships` says what somebody IS; this records what they
// HAVE BEEN, so the membership-over-time report has anything to draw. It
// reconciles rather than being called from the fifteen places memberships are
// written — see services/membership-history.ts for why. Nothing gates it: there
// is no key to wait for, and every night it doesn't run is a night of history
// that has to be inferred later.
const MEMBERSHIP_HISTORY_QUEUE = "membership-history";

// 🛑 THE EQUALITY ANSWERS, REWRITTEN IN RANDOM PHYSICAL ORDER, BEFORE THE DUMP.
// `equality_responses` is protected from a clock join by storing a month rather
// than a moment — and heap order is a clock. Rows sit in insert order, the
// prompt row for the same member is written microseconds later with a real
// timestamp on it, and `row_number() over (order by ctid)` against
// `row_number() over (order by updated_at)` re-links every row. `pg_dump`
// writes COPY in heap order, so the nightly backup carries the join too. See
// services/equality-monitoring.ts and docs/backups.md.
const EQUALITY_SHUFFLE_QUEUE = "equality-shuffle";

// Monthly reachability check on the website addresses of listed members. Fires
// unconditionally: the CHECK is useful with email dormant (the results show on
// the admin record and the member's own profile), and the notice itself holds
// itself back until SES accepts a send. See services/website-check.ts.
const WEBSITE_CHECK_QUEUE = "website-link-check";

// The broken-link report's scan: every link in the Society's own content, weekly
// and on demand from the report's "Check now". A DIFFERENT job from the one
// above and not an extension of it — that one checks members' websites monthly
// and emails the therapist; this one checks the Society's content and emails
// nobody. Sharing a queue would mean one schedule for two populations with
// different owners. See services/content-links.ts.
const CONTENT_LINK_QUEUE = "content-link-scan-exclusive";
// "Retry all" on the "Addresses that could not be placed" report: every member
// whose postcode or town is not on the map is asked of the providers again,
// through the cache and the one-a-second Nominatim gate (home-address.ts). A
// job because a register's worth of towns is minutes, not a request.
const PLACEMENT_RETRY_QUEUE = "placement-retry-exclusive";

/**
 * 🛑 ONE RUN AT A TIME, queued or running, for the two sweeps a person starts
 * by pressing a button. pg-boss's `exclusive` policy is a unique index over a
 * queue's created, retry and active jobs, so a second `send` while one is in
 * any of those states inserts nothing and answers null. Every other queue here
 * is `standard`, where a `singletonKey` collapses nothing.
 *
 * A policy is fixed when a queue is created, so these are new queues rather
 * than the old ones changed. `start()` deletes the standard-policy queues they
 * replace, which takes the old weekly schedule and any job left in them with
 * it; the previous app version creates, schedules and works its own again at
 * its own start, so a rollback keeps both buttons and the Sunday scan.
 */
export const ONE_RUN_QUEUE = { policy: "exclusive" } as const;
const RETIRED_QUEUES = ["content-link-scan", "placement-retry"];

// Building the journal's ~626 MB file archive. A build is minutes of disk and
// CPU, so it never happens inside a request; the daily housekeeping sweep is
// what stops a forgotten build leaving a whole second copy of the journal on
// the same volume. See services/journal-archive-build.ts.
const JOURNAL_ARCHIVE_QUEUE = "journal-archive-build";
type JournalArchiveData = { buildId: string };

// Re-sending a booking confirmation, receipt or refund notice whose send failed
// on a TRANSIENT fault. The claim-first log row that stops a double-send is
// released when a send fails, so the next delivery re-sends — but a webhook has
// already answered 200 by then and Stripe does not redeliver, so without this the
// buyer's only receipt was lost to one SES timeout. See `sendOnce` in
// services/payment-emails.ts.
const PAYMENT_EMAIL_RETRY_QUEUE = "payment-email-retry";

// A proposal's receipt (services/event-proposals.ts). QUEUED, never sent on the
// request, and that is the point rather than a convenience: which receipt goes
// out depends on whether the typed address belongs to a member, and a request
// that looked that up would answer a member's address a little slower than
// anybody else's, and nothing, timing included, may say whose it is.
const PROPOSAL_RECEIPT_QUEUE = "proposal-receipt";
type ProposalReceiptData = { proposalId: string };
// What the reviewers decided about a proposal (services/event-proposals.ts).
// Queued like the receipt, and carrying the moment of the decision it was
// queued for, so a decision changed before this runs sends only the latest.
const PROPOSAL_DECISION_QUEUE = "proposal-decision";
type ProposalDecisionData = { proposalId: string; decidedAt: string };
// An issue of the Circular filed in its archive folder, to be read into the
// archive search (services/newsletter-archive.ts `indexIssue`). Queued from
// every change that can put a PDF there (services/site-media.ts), so a new or
// corrected issue is searchable with no box command.
const NEWSLETTER_INDEX_QUEUE = "newsletter-index";
type NewsletterIndexData = { fileId: string };
type PaymentEmailRetryData = { retry: import("./payment-emails.js").PaymentEmailRetry };

// The office's notice of an email that did not go, where it could not be sent
// (services/refused-email-notice.ts). It holds names and ids, no address or link.
// A failed one is kept two days, so the daily monitoring check counts it.
const MISSED_NOTICE_QUEUE = "missed-email-notice";
export type MissedNotice = { why: "refused" | "unconfirmed"; headline: { one: string; many: string }; missed: import("./refused-email-notice.js").MissedEmail[] };

// The public forms that email an address only if it is on file: forgot
// password, "email me a welcome link" and the mailing-list sign-up. QUEUED,
// for the proposal receipt's reason: the request answers at once and the same
// way for every address, where doing the lookup and the send in the request
// answered a known address slower than an unknown one. The typed address is in
// the job, so a finished job is deleted after an hour.
const ADDRESS_REQUEST_QUEUE = "address-request";
export type AddressRequest =
  | { kind: "password-reset"; email: string; baseUrl: string }
  | { kind: "welcome-link"; email: string; baseUrl: string }
  | { kind: "mailing-list"; email: string; firstName: string; lastName: string; source: string };
type AddressRequestData = { request: AddressRequest };

/** Carry out one queued address request, with the service each form used to
 *  call in the request. */
async function runAddressRequest(request: AddressRequest): Promise<void> {
  if (request.kind === "mailing-list") {
    const { subscribeToMailingList } = await import("./mailing-list.js");
    await subscribeToMailingList(request);
    return;
  }
  const resets = await import("./password-reset.js");
  if (request.kind === "password-reset") await resets.requestPasswordReset(request.email, { baseUrl: request.baseUrl });
  else await resets.requestWelcomeLink(request.email, { baseUrl: request.baseUrl });
}

/**
 * Is the job runner switched off for this process?
 *
 * TWO REASONS, and they are not the same reason.
 *
 * 1. **Under vitest**, so service tests don't spin up pg-boss — they assert the
 *    service's own effects, not the queue, and the queue is smoke-tested
 *    separately. Silent: 3,000 unit tests do not want a warning each.
 *
 * 2. **`HARBOUR_JOBS=off`**, for a SCRIPT that only reads or renders. A
 *    `bun run scripts/…` that imports the app's services gets the whole graph,
 *    and `ensureJobs()` on that path starts a real runner: pg's default pool of
 *    10 plus the session-pinned LISTEN client, ~11 connections that never go
 *    idle because pg-boss polls. Nothing stops several such scripts running
 *    at once, which is what makes it worth a switch rather than a rule nobody
 *    remembers.
 *
 * 🛑 IT IS NOT A PRODUCTION SETTING. Unset means ON, so prod and dev are
 * untouched; `deploy/.env` must never carry it, or the platform would stop
 * sending campaigns and reminders with nothing in the logs to say why. That is
 * also why the warning below names the variable: the failure mode of this
 * switch is silence, so it refuses to be silent.
 */
function jobsDisabled(): "test" | "env" | null {
  if (process.env.NODE_ENV === "test") return "test";
  // Through `env()` rather than `process.env` for the reason db/client.ts sets
  // out: a literal member access is something Vite can REPLACE at build time.
  return env("HARBOUR_JOBS") === "off" ? "env" : null;
}

let warnedJobsOff = false;

/** Say once, per process, that the runner is off — so a script whose enqueue
 *  quietly did nothing has something to find. Silent under vitest (reason 1). */
function warnJobsOff(): void {
  if (warnedJobsOff) return;
  warnedJobsOff = true;
  console.warn("[pg-boss] HARBOUR_JOBS=off — the job runner is not started and every enqueue is skipped. Unset it to queue work.");
}

let bossPromise: Promise<PgBoss> | null = null;

/** What `registerJobs` asks of the runner. */
type JobsBoss = Pick<PgBoss, "createQueue" | "updateQueue" | "deleteQueue" | "work" | "schedule" | "unschedule">;

/**
 * How many connections the job runner's OWN pool may hold.
 *
 * 🛑 PG-BOSS OPENS ITS OWN POOL, SEPARATELY FROM db/client.ts, AND IT IS THE
 * LARGER OF THE TWO. `new PgBoss({ connectionString })` builds a `pg.Pool` from
 * that config (node_modules/pg-boss/dist/db.js), so with no `max` it takes pg's
 * default of 10 — plus one session-pinned `pg.Client` for LISTEN/NOTIFY that
 * sits outside the pool. Twenty `boss.work()` workers below poll it, and twenty
 * pollers saturate ten connections whether or not there is any work.
 *
 * That is invisible in production, where there is one server. It is not
 * invisible on a gate: the middleware starts the runner whenever
 * `import.meta.env.PROD`, and the e2e phase serves the PRODUCTION BUILD — on
 * BOTH its servers — so a three-shard gate runs SIX job runners against one
 * Postgres, enough idle pollers to fill most of its 100 connections.
 *
 * So the number is configurable and the DEFAULT is pg's 10:
 * production keeps exactly what it has. Only the e2e servers are given a small
 * one, and small is safe there because `pg.Pool` QUEUES a request past its max
 * rather than refusing it — twenty pollers issuing millisecond queries wait
 * microseconds on three connections. Three rather than two because the suite
 * does exercise a real worker: `admin-emails.spec.ts` drives a campaign
 * genuinely into `sending` through the `campaign-drain` queue (SES is dormant,
 * so every recipient row stays `queued` and nothing leaves), which is why the
 * runner is sized down here instead of switched off.
 */
function jobsPoolMax(): number | undefined {
  // Through `env()` rather than `process.env` for the reason db/client.ts sets
  // out in capitals: a literal member access is something Vite can REPLACE at
  // build time, and this is read inside a production build.
  const raw = env("JOBS_POOL_MAX");
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`JOBS_POOL_MAX must be a positive integer, not ${raw}`);
  return n;
}

/**
 * 🛑 A BULK SEND'S QUEUE: a long expiry and a short heartbeat.
 *
 * pg-boss fails and retries a job still `active` after `expireInSeconds` (its
 * default is 15 minutes) WITHOUT stopping the handler, so a send longer than
 * that would run twice at once. Four hours is far above the longest send (the
 * whole membership at the 1/sec fallback rate is about 20 minutes).
 *
 * The heartbeat is what notices a send whose process died (a deploy restart
 * mid-send): the worker touches the job every 30 seconds while it runs, and one
 * untouched for 60 is failed and retried, so the send resumes within a minute
 * or two rather than four hours later.
 *
 * A re-run of either kind is safe because every recipient is claimed before it
 * is sent (services/bulk-send.ts).
 *
 * The queue's POLICY stays `standard`: pg-boss cannot change a policy after a
 * queue is created, and a `singletonKey` collapses nothing on a standard queue
 * (ONE_RUN_QUEUE is how a queue here gets one run at a time).
 */
const BULK_SEND_QUEUE = { expireInSeconds: 4 * 3600, heartbeatSeconds: 60 } as const;

/** Create a bulk-send queue, and bring one created before these options up to
 *  date: `createQueue` leaves an existing queue exactly as it was. Applies to
 *  jobs queued from now on; a job keeps the options it was queued with. */
async function createBulkSendQueue(boss: JobsBoss, name: string): Promise<void> {
  await boss.createQueue(name, BULK_SEND_QUEUE);
  await boss.updateQueue(name, BULK_SEND_QUEUE);
}

/** The two one-run sweeps a button starts (and the weekly scan's schedule)
 *  outlast pg-boss's 15-minute default: "Retry all" walks every unplaced member
 *  through the one-a-second Nominatim gate, and the scan paces itself per host.
 *  The bulk-send expiry and heartbeat, for the same reason (BULK_SEND_QUEUE). */
async function createOneRunQueue(boss: JobsBoss, name: string): Promise<void> {
  await boss.createQueue(name, { ...ONE_RUN_QUEUE, ...BULK_SEND_QUEUE });
  await boss.updateQueue(name, BULK_SEND_QUEUE);
}

async function start(): Promise<PgBoss> {
  const max = jobsPoolMax();
  const boss = new PgBoss({ connectionString: resolveDatabaseUrl(), ...(max === undefined ? {} : { max }) });
  boss.on("error", (err: unknown) => console.error("[pg-boss]", err));
  await boss.start();
  await registerJobs(boss);
  return boss;
}

/**
 * Every queue, worker and schedule, on a started runner. Apart from `start`
 * so tests/unit/modules-off.test.ts and modules-sea.test.ts can register
 * against a recording stand-in.
 *
 * 🛑 A MODULE THAT IS OFF HERE REGISTERS NOTHING (lib/modules.ts): the
 * journal's DOI, archive and call queues, and its housekeeping steps
 * (`dailyHousekeeping`). UKCP's reminders ride the renewal-reminders run,
 * which the UKCP renewals switch already silences, and the switch reads Off
 * while the module is.
 */
export async function registerJobs(boss: JobsBoss): Promise<void> {
  const journal = moduleOn("journal");
  await boss.createQueue(CAMPAIGN_SEND_QUEUE);
  await createBulkSendQueue(boss, CAMPAIGN_DRAIN_QUEUE);
  await boss.work<CampaignSendData>(CAMPAIGN_SEND_QUEUE, async (jobs) => {
    // Import the service lazily to avoid a jobs↔service import cycle at boot.
    const { runScheduledSend } = await import("./campaigns.js");
    for (const job of jobs) await runScheduledSend(job.data.campaignId, job.data.scheduledAtMs);
  });
  // One campaign drain at a time — drainCampaign paces itself to the SES rate, and
  // claims each row before sending it, so a restart mid-send re-drains only the
  // rows nobody has claimed.
  await boss.work<CampaignDrainData>(CAMPAIGN_DRAIN_QUEUE, { batchSize: 1 }, async (jobs) => {
    const { drainCampaign } = await import("./campaigns.js");
    for (const job of jobs) await drainCampaign(job.data.campaignId, { attempt: job.data.attempt ?? 1 });
  });
  if (journal) {
    await boss.createQueue(DOI_DEPOSIT_QUEUE);
    await boss.createQueue(DOI_CHECK_QUEUE);
    // One deposit at a time (batchSize 1) — politeness to Crossref.
    await boss.work<DoiJobData>(DOI_DEPOSIT_QUEUE, { batchSize: 1 }, async (jobs) => {
      const { runDoiDeposit } = await import("./doi.js");
      for (const job of jobs) await runDoiDeposit(doiTarget(job.data), job.data.byMemberId);
    });
    await boss.work<DoiJobData>(DOI_CHECK_QUEUE, { batchSize: 1 }, async (jobs) => {
      const { runDoiStatusCheck } = await import("./doi.js");
      for (const job of jobs) await runDoiStatusCheck(doiTarget(job.data), job.data.byMemberId, job.data.attempt ?? 1);
    });
  }
  await boss.createQueue(PENDING_EXPIRY_QUEUE);
  await boss.work(PENDING_EXPIRY_QUEUE, async (jobs) => {
    const { expireAbandonedJoins } = await import("./membership.js");
    for (const _ of jobs) await expireAbandonedJoins();
  });
  await boss.createQueue(SEAT_HOLD_SWEEP_QUEUE);
  await boss.work(SEAT_HOLD_SWEEP_QUEUE, async (jobs) => {
    const { sweepExpiredSeatHolds } = await import("./event-seat-hold.js");
    for (const _ of jobs) await sweepExpiredSeatHolds();
  });
  await boss.createQueue(WAITING_LIST_SWEEP_QUEUE);
  await boss.work(WAITING_LIST_SWEEP_QUEUE, async (jobs) => {
    const { clearStartedWaitingLists } = await import("./event-waiting-list.js");
    for (const _ of jobs) await clearStartedWaitingLists();
  });
  await boss.createQueue(MEMBERSHIP_HISTORY_QUEUE);
  // 🛑 createQueue BEFORE work(), and this is not optional in pg-boss v12: a
  // worker on an uncreated queue logs "Queue … does not exist" on every poll and
  // the job sits at `queued` for ever. Found by pressing the button and watching
  // the row never move — every other queue here does the same two-step.
  if (journal) {
    // The heartbeat is what says a build's process died; the retry it causes
    // marks that build failed (services/journal-archive-build.ts).
    await createBulkSendQueue(boss, JOURNAL_ARCHIVE_QUEUE);
    // batchSize 1: one 626 MB build at a time. Two at once would double the disk
    // and the CPU to produce two copies of the same thing.
    await boss.work<JournalArchiveData>(JOURNAL_ARCHIVE_QUEUE, { batchSize: 1 }, async (jobs) => {
      const { runArchiveBuild } = await import("./journal-archive-build.js");
      for (const job of jobs) await runArchiveBuild(job.data.buildId);
    });
  }

  await boss.createQueue(HOUSEKEEPING_QUEUE);
  await boss.work(HOUSEKEEPING_QUEUE, async (jobs) => {
    for (const _ of jobs) await dailyHousekeeping();
  });

  await boss.createQueue(EQUALITY_SHUFFLE_QUEUE);
  await boss.work(EQUALITY_SHUFFLE_QUEUE, async (jobs) => {
    const { shuffleEqualityResponses } = await import("./equality-monitoring.js");
    for (const _ of jobs) {
      const n = await shuffleEqualityResponses();
      console.log(`[equality-shuffle] rewrote ${n} response row(s) in random order`);
    }
  });

  await boss.work(MEMBERSHIP_HISTORY_QUEUE, async (jobs) => {
    const { reconcileMembershipPeriods } = await import("./membership-history.js");
    for (const _ of jobs) await reconcileMembershipPeriods();
  });
  await boss.createQueue(PAYMENT_EMAIL_RETRY_QUEUE);
  await boss.work<PaymentEmailRetryData, void, { includeMetadata: true }>(PAYMENT_EMAIL_RETRY_QUEUE, { includeMetadata: true }, async (jobs) => {
    const { runPaymentEmailRetry } = await import("./payment-emails.js");
    for (const job of jobs) await runPaymentEmailRetry(job.data.retry, { lastAttempt: job.retryCount >= job.retryLimit });
  });
  await boss.createQueue(MISSED_NOTICE_QUEUE, { deleteAfterSeconds: 2 * 24 * 60 * 60 });
  await boss.work<MissedNotice>(MISSED_NOTICE_QUEUE, async (jobs) => {
    const { tellStaffMissed } = await import("./refused-email-notice.js");
    for (const job of jobs) {
      const { why, headline, missed } = job.data;
      if (!(await tellStaffMissed(why, headline, missed, { retry: false }))) throw new Error("the office's notice of a missed email did not go");
    }
  });
  await boss.createQueue(PROPOSAL_RECEIPT_QUEUE);
  await boss.work<ProposalReceiptData, void, { includeMetadata: true }>(PROPOSAL_RECEIPT_QUEUE, { includeMetadata: true }, async (jobs) => {
    const { sendProposalReceipt } = await import("./event-proposals.js");
    for (const job of jobs) await sendProposalReceipt(job.data.proposalId, new Date(), job.retryCount >= job.retryLimit);
  });
  await boss.createQueue(ADDRESS_REQUEST_QUEUE, { deleteAfterSeconds: 3600 });
  await boss.work<AddressRequestData>(ADDRESS_REQUEST_QUEUE, async (jobs) => {
    for (const job of jobs) await runAddressRequest(job.data.request);
  });
  await boss.createQueue(PROPOSAL_DECISION_QUEUE);
  await boss.work<ProposalDecisionData, void, { includeMetadata: true }>(PROPOSAL_DECISION_QUEUE, { includeMetadata: true }, async (jobs) => {
    const { sendProposalDecision } = await import("./event-proposals.js");
    for (const job of jobs) await sendProposalDecision(job.data.proposalId, job.data.decidedAt, job.retryCount >= job.retryLimit);
  });
  await boss.createQueue(NEWSLETTER_INDEX_QUEUE);
  await boss.work<NewsletterIndexData>(NEWSLETTER_INDEX_QUEUE, async (jobs) => {
    const { indexIssue } = await import("./newsletter-archive.js");
    for (const job of jobs) await indexIssue(job.data.fileId);
  });
  await boss.createQueue(EVENT_FEEDBACK_QUEUE);
  await boss.work(EVENT_FEEDBACK_QUEUE, async (jobs) => {
    const { runFeedbackEmails } = await import("./event-feedback.js");
    for (const _ of jobs) {
      const r = await runFeedbackEmails();
      if (r.events > 0 || r.reminders > 0 || r.reports > 0) console.log(`[event-feedback] ${r.events} event(s), ${r.sent} email(s), ${r.reminders} reminder(s), ${r.reports} report(s) sent`);
    }
  });

  await boss.createQueue(RENEWAL_REMINDERS_QUEUE);
  // 🛑 No retries, as the welcome reminders below: a run that gave up must end
  // failed, and an immediate second one would try more people into the same
  // outage. Tomorrow's run takes the rest.
  await boss.updateQueue(RENEWAL_REMINDERS_QUEUE, { retryLimit: 0 });
  // 🛑 THIS RUN REPORTS ITS COUNTS, ON EVERY LIVE RUN: a silent job and a job
  // with nothing to do are the two states that must not look alike here.
  await boss.work(RENEWAL_REMINDERS_QUEUE, async (jobs): Promise<SendJobOutput | undefined> => {
    const { runRenewalReminderJob } = await import("./renewal-reminders.js");
    let output: SendJobOutput | undefined;
    for (const _ of jobs) {
      const summary = await runRenewalReminderJob();
      if (summary) output = { summary }; // null while dormant: no counts to report
    }
    return output;
  });
  // One run sends a batch (lib/welcome-reminders.ts), so it has a bulk send's
  // expiry, and reports what it did like the renewal reminders.
  await createBulkSendQueue(boss, WELCOME_REMINDERS_QUEUE);
  // 🛑 No retries: a failed run already claimed what it tried, and an immediate
  // second one would claim the next people into the same outage. Tomorrow's run
  // takes the rest.
  await boss.updateQueue(WELCOME_REMINDERS_QUEUE, { retryLimit: 0 });
  await boss.work(WELCOME_REMINDERS_QUEUE, async (jobs): Promise<SendJobOutput | undefined> => {
    const { runWelcomeReminders, welcomeReminderRunFailed, welcomeReminderSummary } = await import("./welcome-reminders.js");
    let output: SendJobOutput | undefined;
    for (const _ of jobs) {
      const r = await runWelcomeReminders();
      if (!r.emailLive) continue;
      const summary = welcomeReminderSummary(r);
      console.log(`[welcome-reminders] ${summary}`);
      if (welcomeReminderRunFailed(r)) throw new Error(`[welcome-reminders] ${summary}`);
      output = { summary };
    }
    return output;
  });
  for (const kind of SCHEDULED_EMAIL_KINDS.filter((k) => journal || k !== "journal-call")) {
    // An event reminder sends to its whole audience inside the job, so these
    // are bulk-send queues too.
    await createBulkSendQueue(boss, kind);
    await boss.work<ScheduledEmailData>(kind, { batchSize: 1 }, async (jobs) => {
      const { runScheduledEmail } = await import("./scheduled-emails.js");
      for (const job of jobs) await runScheduledEmail(kind, job.data.reminderId ?? job.data.callId ?? "", job.data.sendAtMs, job.data);
    });
  }
  await boss.createQueue(MAILCHIMP_SYNC_QUEUE);
  await boss.work(MAILCHIMP_SYNC_QUEUE, async (jobs): Promise<SendJobOutput | undefined> => {
    const { syncMailchimpAudience, syncSummary, importMailchimpCampaigns, nightlyReconcileOptOuts } = await import("./mailchimp-sync.js");
    let output: SendJobOutput | undefined;
    for (const _ of jobs) {
      // Import FIRST, sync LAST. Both record into the extension's single
      // lastError/lastSyncAt slot, so whichever runs last wins the admin display —
      // and the audience sync's record is the one that must not be masked: with the
      // old order, a sync refusal (e.g. the live-audience guard firing every night)
      // was immediately overwritten by a green import record, so the admin showed a
      // healthy sync that was in fact being refused nightly.
      await importMailchimpCampaigns();
      // Pull consent truth IN before pushing the audience OUT, so the push already
      // reflects overnight unsubscribes rather than re-asserting stale consent.
      await nightlyReconcileOptOuts();
      const result = await syncMailchimpAudience();
      if (result.skipped) continue;
      output = { summary: syncSummary(result) };
      console.log(`[mailchimp-sync] ${output.summary}`);
    }
    return output;
  });
  await boss.createQueue(MAILCHIMP_ARCHIVE_QUEUE, { deleteAfterSeconds: 3600 });
  await boss.work<MailchimpArchiveData, void, { includeMetadata: true }>(MAILCHIMP_ARCHIVE_QUEUE, { includeMetadata: true }, async (jobs) => {
    const { retryMailchimpArchive } = await import("./mailchimp-sync.js");
    for (const job of jobs) await retryMailchimpArchive(job.data.email, job.retryCount >= job.retryLimit);
  });
  await boss.createQueue(MERGE_MANDATE_QUEUE);
  await boss.work(MERGE_MANDATE_QUEUE, async () => {
    const { sweepMergeMandates } = await import("./merge-mandates.js");
    await sweepMergeMandates();
  });
  await boss.createQueue(LAPSE_QUEUE);
  // No retries, for the reason on the renewal reminders: the notices it could
  // not send go out on the next night's run.
  await boss.updateQueue(LAPSE_QUEUE, { retryLimit: 0 });
  await boss.work(LAPSE_QUEUE, async (jobs): Promise<SendJobOutput> => {
    const { runLapseJob } = await import("./lapse-memberships.js");
    let output: SendJobOutput = { summary: "" };
    for (const _ of jobs) output = { summary: await runLapseJob() };
    return output;
  });
  await boss.createQueue(AUTO_ARCHIVE_QUEUE);
  await boss.work(AUTO_ARCHIVE_QUEUE, async (jobs) => {
    const { runAutoArchive } = await import("./auto-archive.js");
    for (const _ of jobs) await runAutoArchive();
  });
  await boss.createQueue(WEBSITE_CHECK_QUEUE);
  // batchSize 1: the run paces itself internally (MAX_CONCURRENT in flight,
  // MAX_PER_HOST per host). Two overlapping runs would double both caps and
  // undo the politeness they exist for.
  await boss.work(WEBSITE_CHECK_QUEUE, { batchSize: 1 }, async (jobs) => {
    const { runWebsiteLinkCheck } = await import("./website-check.js");
    for (const _ of jobs) {
      const r = await runWebsiteLinkCheck();
      console.log(`[website-check] checked ${r.checked}, skipped ${r.skipped} (host cap), broken ${r.broken}, notified ${r.notified}`);
    }
  });
  for (const name of RETIRED_QUEUES) await boss.deleteQueue(name);
  await createOneRunQueue(boss, CONTENT_LINK_QUEUE);
  // batchSize 1 and one run at a time (ONE_RUN_QUEUE): the run paces itself
  // (one request per host per second, MAX_CONCURRENT in flight), and a second
  // run straight after the first would ask every host the same questions again,
  // the volume the pacing exists to avoid and the one that gets a checker blocked.
  await boss.work(CONTENT_LINK_QUEUE, { batchSize: 1 }, async (jobs) => {
    const { runContentLinkScan } = await import("./content-links.js");
    for (const _ of jobs) {
      const r = await runContentLinkScan();
      console.log(`[content-links] ${r.links} links in ${r.occurrences} places · fetched ${r.checked} · resolved ${r.resolved} internal · ${r.imported} from member checks`);
    }
  });
  await createOneRunQueue(boss, PLACEMENT_RETRY_QUEUE);
  // batchSize 1 and one run at a time: the sweep paces itself on the Nominatim
  // gate, and a second would ask about the same rows twice.
  await boss.work(PLACEMENT_RETRY_QUEUE, { batchSize: 1 }, async (jobs) => {
    const { retryAllUnplaced } = await import("./home-address.js");
    for (const _ of jobs) {
      const r = await retryAllUnplaced();
      console.log(`[placement-retry] tried ${r.tried}, placed ${r.placed}`);
    }
  });
  await boss.createQueue(ZOOM_ATTENDANCE_QUEUE);
  await boss.work<ZoomAttendanceData>(ZOOM_ATTENDANCE_QUEUE, { batchSize: 1 }, async (jobs) => {
    const { reconcileEventAttendance } = await import("./event-zoom.js");
    for (const job of jobs) await reconcileEventAttendance(job.data.eventId, job.data.occurrenceUuid);
  });
  // Daily at 03:00 UTC. schedule() upserts by queue name, so re-running on every
  // boot is idempotent (one schedule, not one per restart).
  await boss.schedule(PENDING_EXPIRY_QUEUE, "0 3 * * *");
  // Daily at 03:15 UTC, beside the join tidy. Nightly is enough for a backstop:
  // the webhook gives a place back minutes after its hold ends, and this only
  // catches the delivery that never came.
  await boss.schedule(SEAT_HOLD_SWEEP_QUEUE, "15 3 * * *");
  await boss.schedule(WAITING_LIST_SWEEP_QUEUE, "20 3 * * *");
  // Daily at 08:00 UTC — a civil hour for member-facing reminder emails.
  await boss.schedule(RENEWAL_REMINDERS_QUEUE, "0 8 * * *");
  // Daily at 10:00 UTC: a civil hour in London, winter and summer.
  await boss.schedule(WELCOME_REMINDERS_QUEUE, "0 10 * * *");
  // Daily at 09:00 UTC: a civil hour in London, winter and summer.
  await boss.schedule(EVENT_FEEDBACK_QUEUE, dailyCron(FEEDBACK_RUN_UTC));
  // Daily at 07:00 UTC, an hour BEFORE the renewal reminders.
  await boss.schedule(HOUSEKEEPING_QUEUE, dailyCron(HOUSEKEEPING_UTC));
  for (const name of RETIRED_SCHEDULES) await boss.unschedule(name);
  // Daily at 04:00 UTC, AFTER the pending-expiry sweep and before the office is
  // awake: a membership should be lapsed by the time anyone looks at it, not
  // halfway through the working day.
  await boss.schedule(MERGE_MANDATE_QUEUE, "* * * * *");
  await boss.schedule(LAPSE_QUEUE, "0 4 * * *");
  // Daily at 04:00 UTC — after the backups, before the office starts.
  await boss.schedule(MAILCHIMP_SYNC_QUEUE, "0 4 * * *");
  // Daily at 02:00 UTC, BEFORE the 03:00 pending-join expiry — so a join that is
  // about to be expired is still recorded as the membership it briefly was,
  // rather than vanishing from history unrecorded.
  await boss.schedule(MEMBERSHIP_HISTORY_QUEUE, "0 2 * * *");
  // Daily at 02:45 UTC, BEFORE the 03:00 UTC database dump (docs/backups.md) and
  // after the history reconcile above. Unconditional: every night it does not
  // run is a night whose responses sit in the backup in the order they arrived,
  // beside a prompts table that timestamps the same request.
  await boss.schedule(EQUALITY_SHUFFLE_QUEUE, "45 2 * * *");
  // THE 1st OF THE MONTH at 05:00 UTC (§29: "archived on the 1st of the month").
  // Monthly, not daily, on purpose: archiving is a filing decision the office
  // should be able to anticipate and check after, not something that trickles
  // through the register every night. 05:00 puts it after the backups and the
  // nightly jobs above, so a bad run is already captured in that night's backup.
  await boss.schedule(AUTO_ARCHIVE_QUEUE, "0 5 1 * *");
  // THE 2nd OF THE MONTH at 06:00 UTC. Monthly because a link that broke
  // yesterday is not news and a therapist does not want a nightly report on
  // their own website; the 2nd rather than the 1st so it does not land in the
  // same hour as the archive sweep above, and 06:00 so a member's notice
  // arrives at a civil hour rather than in the middle of the night.
  await boss.schedule(WEBSITE_CHECK_QUEUE, "0 6 2 * *");
  // SUNDAYS at 02:30 UTC. Weekly, not monthly: this is the Society's OWN
  // content, an editor is expected to act on it, and a month-old list is a list
  // somebody has already published a second broken link into. Not nightly
  // either — most of these addresses are somebody else's server, and asking a
  // few hundred of them every night for a page that changes twice a year is a
  // volume we would not want pointed at us. Sunday because a report waiting on
  // Monday morning gets read; 02:30 to sit between the 02:00 and 03:00 sweeps.
  await boss.schedule(CONTENT_LINK_QUEUE, "30 2 * * 0");
}

/**
 * The daily housekeeping job's body. Each step stands alone, so one that throws
 * leaves the others to run; each logs only when it did something, because a
 * net that reports every empty morning is not read on the morning it catches
 * something.
 *
 * 🛑 THEN THROWS if any step threw, naming them, so the job ends `failed` and
 * monitor-daily's nightly-jobs check (D5) sees it. A pg-boss retry re-runs
 * every step, which is harmless: each is a sweep.
 */
export async function dailyHousekeeping(now: Date = new Date()): Promise<void> {
  type Step = [string, () => Promise<string | null>];
  // The journal's steps only while the journal is on (lib/modules.ts).
  const journal: Step[] = [
    [
      "journal-calls",
      async () => {
        const n = await (await import("./journal-calls.js")).sweepDueJournalCalls(now);
        return n > 0 ? `sweep re-ran ${n} call(s) whose send time had passed` : null;
      },
    ],
    [
      "journal-archive",
      async () => {
        const { deleted, freedBytes } = await (await import("./journal-archive-build.js")).sweepExpiredArchives();
        return deleted ? `swept ${deleted} expired archive(s), freed ${Math.round(freedBytes / 1024 / 1024)} MB` : null;
      },
    ],
    [
      "journal-issue-build",
      async () => {
        const { swept } = await (await import("./journal-issue-build.js")).sweepExpiredIssueBuilds();
        return swept ? `swept ${swept} expired build folder(s)` : null;
      },
    ],
  ];
  const steps: Step[] = [
    [
      "refunds",
      async () => {
        const { asked, released } = await (await import("./refund-sweep.js")).sweepWaitingRefunds(now);
        return asked ? `asked Stripe about ${asked} payment(s) with a refund waiting; ${released} never received` : null;
      },
    ],
    [
      "refunds-recent",
      async () => {
        const { failed, made, left } = await (await import("./refund-sweep.js")).sweepRecentRefunds(now);
        return failed.length || made.length || left.length ? `applied ${failed.length} failed and ${made.length} made refund(s) Harbour had not heard of; left ${left.length} imported` : null;
      },
    ],
    ...(moduleOn("journal") ? journal : []),
    [
      "conference-calls",
      async () => {
        const n = await (await import("./conference-calls.js")).sweepDueConferenceCalls(now);
        return n > 0 ? `sweep re-ran ${n} call(s) whose send time had passed` : null;
      },
    ],
    [
      "rate-limits",
      async () => {
        const n = await (await import("./rate-limit.js")).pruneExpiredLimits();
        return n > 0 ? `deleted ${n} expired counter(s)` : null;
      },
    ],
    [
      // What Undo puts back from an agent's change, values included (an access
      // need among them), is kept 30 days (services/agent-record.ts).
      "agent-undo",
      async () => {
        const n = await (await import("./agent-record.js")).pruneAgentUndo();
        return n > 0 ? `cleared what Undo keeps from ${n} agent change(s)` : null;
      },
    ],
    [
      // A website file in the bin goes for good 30 days on
      // (services/site-file-bin.ts), and a key's upload and preview links once
      // they expire, with any bytes still waiting (services/agent-links.ts).
      "website-bin",
      async () => {
        const n = await (await import("./site-file-bin.js")).purgeExpiredBin();
        const l = await (await import("./agent-links.js")).pruneAgentLinks();
        return n + l > 0 ? `deleted ${n} binned file(s) for good, ${l} expired agent link(s)` : null;
      },
    ],
  ];
  const failed: string[] = [];
  for (const [name, step] of steps) {
    try {
      const line = await step();
      if (line) console.log(`[${name}] ${line}`);
    } catch (err) {
      console.error(`[housekeeping] ${name} failed`, err);
      failed.push(name);
    }
  }
  if (failed.length > 0) throw new Error(`[housekeeping] ${failed.length} step(s) failed: ${failed.join(", ")}`);
}

/**
 * Start the job runner once per process (idempotent). A failed start is not
 * cached, so the next call retries.
 *
 * 🛑 RETURNS NULL WHEN THE RUNNER IS OFF, rather than throwing. Every caller
 * therefore has to say what it does without a queue, at the point where that
 * decision belongs — see the `if (!boss)` line in each enqueue below. Throwing
 * would have turned "this script does not need jobs" into a stack trace in the
 * middle of a screenshot run, which is not an improvement on 11 idle
 * connections.
 */
export function ensureJobs(): Promise<PgBoss | null> {
  const off = jobsDisabled();
  if (off) {
    if (off === "env") warnJobsOff();
    return Promise.resolve(null);
  }
  if (!bossPromise) {
    bossPromise = start().catch((err) => {
      bossPromise = null;
      throw err;
    });
  }
  return bossPromise;
}

/** Queue a campaign to send at `when`. The job carries the intended time so a
 *  stale job (after a reschedule/unschedule) can recognise itself and no-op. */
export async function enqueueScheduledSend(campaignId: string, when: Date): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(CAMPAIGN_SEND_QUEUE, { campaignId, scheduledAtMs: when.getTime() }, { startAfter: when });
}

/** Queue a campaign's drain (work its queued recipients through SES). Retries
 *  cover a worker dying mid-drain: the drain re-queries the queued rows and
 *  claims each before sending, so a retry, or a second drain of the same
 *  campaign, resumes without sending anyone a second copy. */
export async function enqueueCampaignDrain(campaignId: string, startAfter?: Date, attempt?: number): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  // `startAfter` is the send's countdown, whatever the office has set it to —
  // and `now` when it is Off (services/campaigns.ts). The drain
  // ALSO refuses to dispatch before the campaign's own `sendsAt`, so a job that
  // arrives early — a retry, a restart, a clock that disagrees — still waits.
  // Belt and braces, because the thing being prevented is an email that cannot
  // be recalled.
  await boss.send(CAMPAIGN_DRAIN_QUEUE, { campaignId, ...(attempt ? { attempt } : {}) }, { retryLimit: 3, retryBackoff: true, ...(startAfter ? { startAfter } : {}) });
}

/** Queue one scheduled email to fire at `when`. No `singletonKey`: a
 *  reschedule adds a fresh job and the old one no-ops on the `sendAtMs`
 *  mismatch. */
export async function enqueueScheduledEmail(kind: ScheduledEmailKind, id: string, when: Date, again: ReminderTry & { startAfter?: Date } = {}): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  const { startAfter = when, ...go } = again;
  const data: ScheduledEmailData = kind === "event-reminder" ? { reminderId: id, sendAtMs: when.getTime(), ...go } : { callId: id, sendAtMs: when.getTime() };
  await boss.send(kind, data, { startAfter });
}

/** Run the Mailchimp projection now (the admin's "Sync now" button). No-ops when
 *  the extension is off or unconfigured. A second press queues a second sync,
 *  which is harmless: the projection writes the same state again. */
export async function enqueueMailchimpSync(): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(MAILCHIMP_SYNC_QUEUE, {});
}

/** Check in a minute that an address which may not be mailed is archived in
 *  Mailchimp, and keep trying for about half an hour if it is not taken. */
export async function enqueueMailchimpArchiveCheck(email: string): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(MAILCHIMP_ARCHIVE_QUEUE, { email }, { startAfter: 60, retryLimit: 5, retryBackoff: true, retryDelay: 60 });
}

/** Reconcile who actually attended an online event, a few minutes after its Zoom
 *  meeting ends (the participant report lags), for the occurrence that ended.
 *  Zoom retries `meeting.ended`, so one meeting can queue this more than once;
 *  every run is safe. Six retries with backoff from five minutes, which spreads
 *  them over several hours, since a report can take that long; after that,
 *  staff read it again from the event's Attendees tab. */
export async function enqueueZoomAttendance(eventId: string, occurrenceUuid?: string, delaySeconds = 300): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  const data: ZoomAttendanceData = occurrenceUuid ? { eventId, occurrenceUuid } : { eventId };
  await boss.send(ZOOM_ATTENDANCE_QUEUE, data, { startAfter: delaySeconds, retryLimit: 6, retryDelay: 300, retryBackoff: true });
}

/** A press of a one-run button: the job it queued, or the one already queued
 *  or running that it collapsed into (`queued: false`). `jobId` is null only
 *  when that run finished between the two questions. */
export type OneRun = { jobId: string | null; queued: boolean };

/**
 * Queue a job on a ONE_RUN_QUEUE, or find the run already in flight. Exported
 * for the integration test, which drives it against a real pg-boss.
 */
export async function sendOneRun(boss: PgBoss, name: string, options: { retryLimit: number }): Promise<OneRun> {
  const id = await boss.send(name, {}, options);
  if (id) return { jobId: id, queued: true };
  const inFlight = (await boss.findJobs(name)).find((j) => j.state === "created" || j.state === "retry" || j.state === "active");
  return { jobId: inFlight?.id ?? null, queued: false };
}

/**
 * Queue a broken-link scan, from the report's "Check now". False when one is
 * already queued or running, which this press joins rather than repeats: there
 * is one site to scan, and a second sweep straight after the first would ask
 * everybody else's servers the same questions twice. The screen waits on the
 * report's figures either way. False too when the runner is off.
 */
export async function enqueueContentLinkScan(): Promise<boolean> {
  const boss = await ensureJobs();
  if (!boss) return false;
  return (await sendOneRun(boss, CONTENT_LINK_QUEUE, { retryLimit: 1 })).queued;
}

/**
 * Queue the "Retry all" sweep of unplaced addresses. Returns the job the
 * report polls to completion before it reloads: the one this press queued, or
 * the one already queued or running (`queued: false`), so a second press waits
 * for the first run instead of starting another. Null when the runner is off,
 * as it is under the test runner.
 */
export async function enqueuePlacementRetry(): Promise<OneRun | null> {
  const boss = await ensureJobs();
  if (!boss) return null;
  return sendOneRun(boss, PLACEMENT_RETRY_QUEUE, { retryLimit: 1 });
}

/** Where a queued placement retry has got to: still waiting, running, or
 *  finished (however it finished — the rows say what happened). Null for an
 *  id pg-boss no longer holds, which the report treats as finished. */
export async function placementRetryState(jobId: string): Promise<"queued" | "running" | "done" | null> {
  const boss = await ensureJobs();
  if (!boss) return null;
  const job = await boss.getJobById(PLACEMENT_RETRY_QUEUE, jobId);
  if (!job) return null;
  if (job.state === "created" || job.state === "retry") return "queued";
  if (job.state === "active") return "running";
  return "done";
}

/**
 * Queue a re-send of a payment email whose send failed transiently.
 *
 * Two jobs for the same row are harmless: the send claims its log row before it
 * goes (`sendOnce` in services/payment-emails.ts), so whichever runs second
 * finds it sent. A failure inside the job throws, so this job is retried and no
 * other is queued.
 * Retried with backoff for a couple of hours: an SES fault that outlasts that
 * is an outage somebody is already looking at.
 */
export async function enqueuePaymentEmailRetry(retry: import("./payment-emails.js").PaymentEmailRetry): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(PAYMENT_EMAIL_RETRY_QUEUE, { retry }, { retryLimit: 6, retryBackoff: true, retryDelay: 60 });
}

/** Queue the office's notice to be tried again, for over a day: what stopped
 *  the email stops it too. */
export async function enqueueMissedNotice(notice: MissedNotice): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(MISSED_NOTICE_QUEUE, notice, { retryLimit: 9, retryDelay: 300, retryBackoff: true, startAfter: 300 });
}

/**
 * Queue a proposal's receipt, once, from the submission that made the
 * proposal. Retried with backoff for a transient SES failure (the send throws
 * only for that — dormant email is not one).
 */
export async function enqueueProposalReceipt(proposalId: string): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(PROPOSAL_RECEIPT_QUEUE, { proposalId }, { retryLimit: 5, retryBackoff: true, retryDelay: 60 });
}

/** Queue a public form's address request (ADDRESS_REQUEST_QUEUE). Retried for
 *  a transient SES failure; each service's own per-person limit still holds. */
export async function enqueueAddressRequest(request: AddressRequest): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(ADDRESS_REQUEST_QUEUE, { request }, { retryLimit: 3, retryBackoff: true, retryDelay: 30 });
}

/**
 * Queue the email for a reviewer's decision, carrying the moment decided. The
 * send no-ops when the proposal has been decided again since, so of two
 * decisions both still waiting only the latest is sent, while one changed
 * after the first email went sends the second.
 */
export async function enqueueProposalDecision(proposalId: string, decidedAt: Date): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  const at = decidedAt.toISOString();
  await boss.send(PROPOSAL_DECISION_QUEUE, { proposalId, decidedAt: at }, { retryLimit: 5, retryBackoff: true, retryDelay: 60 });
}

/** Queue the reading of one issue of the Circular into the archive search.
 *  Retried with backoff; the job reads the file as it is when it runs, so two
 *  queued for one file index the latest bytes twice and no more. */
export async function enqueueNewsletterIndex(fileId: string): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(NEWSLETTER_INDEX_QUEUE, { fileId }, { retryLimit: 5, retryBackoff: true, retryDelay: 30 });
}

/** Queue a DOI deposit; retries with backoff handle transient Crossref
 *  failures. Two requests for the same article queue two deposits, and Crossref
 *  takes the second as an update of the first. */
export async function enqueueDoiDeposit(target: DoiTarget, byMemberId: string): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(DOI_DEPOSIT_QUEUE, { ...target, byMemberId }, { retryLimit: 5, retryBackoff: true, retryDelay: 60 });
}

/** Queue a (delayed) Crossref status poll for a submitted DOI. */
export async function enqueueDoiStatusCheck(target: DoiTarget, byMemberId: string, attempt: number, startAfterSeconds: number): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(DOI_CHECK_QUEUE, { ...target, byMemberId, attempt }, { startAfter: startAfterSeconds });
}

/**
 * Queue a journal file-archive build.
 *
 * The row is created first (services/journal-archive-build.ts) so the admin has
 * something to show immediately; this only asks the runner to pick it up. A
 * double-click is harmless because the build runs only from `queued` and one job
 * runs at a time: a second job for the same build finds it built and returns.
 */
export async function enqueueJournalArchiveBuild(buildId: string): Promise<void> {
  const boss = await ensureJobs();
  if (!boss) return;
  await boss.send(JOURNAL_ARCHIVE_QUEUE, { buildId }, { retryLimit: 1 });
}

