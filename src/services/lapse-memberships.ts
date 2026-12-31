import { and, eq, gte, inArray, isNotNull, lt, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db, type DbOrTx } from "../db/client.js";
import { auditLog, members, membershipTiers, memberships } from "../db/schema/index.js";
import { recordAuditIn } from "./audit.js";
import { isEmailConfigured } from "./email.js";
import { deliverReminder, newSendRun, noteOutcome, tellStaffOfRefused, unsent } from "./renewal-reminders.js";
import { liveMembership } from "./membership-check.js";
import { cancelMandateForLapsedMembership, cancelOneMandate, hasStripePaymentAhead } from "./stripe-mandates.js";
import { isStripeConfigured } from "./stripe.js";
import { baseUrl } from "../lib/env.js";
import { longDayKey } from "../lib/format.js";
import { lastDayPaidKey } from "../lib/member-admin.js";
import { tierNeverExpires } from "../lib/membership-tiers.js";
import { welcomeGate, type WelcomeGate } from "./welcome-gate.js";
import { nameOf } from "../lib/member-name.js";

// The lapse job: moves a membership from active to lapsed once its end date is
// past the grace period. The directory, journal access, the Lapsed audience and
// the auto-archive job all read the status it writes.
//
// 🛑 It does not run while Stripe is dormant. Auto-renewers rebill through
// Stripe; with no STRIPE_SECRET_KEY nothing rebills, so every membership would
// pass its grace period and lapse because the Society cannot take the money,
// not because the member left. The gate is `isStripeConfigured()`, and the
// run-book switches billing on at cut-over.

/** How long after a membership's end date passes before the job marks it
 *  lapsed. The generous end of the range, because the two errors do not cost the
 *  same: lapsing a late payer early revokes their listing and journal access,
 *  lapsing them late costs nothing measurable. */
export const MEMBERSHIP_GRACE_DAYS = 30;

/**
 * What the job changed AND what it refused to change. Every skip is counted by
 * reason, as the auto-archive report does: a job that quietly passes over
 * people is as bad as one that wrongly acts on them.
 */
export type LapseReport = {
  lapsed: number;
  skipped: {
    /** No end date at all — indefinite, so there is nothing to be late for. */
    noEndDate: number;
    /** End date passed, but not yet by the full grace period. */
    withinGrace: number;
    /** Honorary and life: a tier that bills nothing has no renewal to miss. */
    exempt: number;
    /** Came across from WordPress and not yet sent the cut-over welcome, so
     *  they cannot sign in to renew (services/welcome-gate.ts). */
    awaitingWelcome: number;
    /** Renewed or otherwise changed after the job read the row. */
    changedSinceRead: number;
    /** Stripe has a payment covering a period still inside its grace window. */
    paidAhead: number;
  };
  /** The grace period this run used, in days. */
  graceDays: number;
  /** Skipped because billing is dormant — the whole run, if so. */
  ranWhileDormant: boolean;
  /** Names, capped, so the Activity line stays readable. */
  sample: string[];
  /** What the members whose membership just ended were TOLD. */
  notice: LapseNoticeResult;
  /** Why this run could not look for earlier lapses' subscriptions still live. */
  mandatesNotChecked?: string;
};

const SAMPLE_CAP = 10;

/**
 * 🛑 The eligibility rule, deliberately conservative, like the auto-archive
 * job's (§34).
 *
 * A membership lapses only where an end date EXISTS and is more than the grace
 * period past. A NULL end date means indefinite, not "expired long ago": every
 * active membership without one is honorary or comped, so reading NULL as
 * expired would revoke the memberships the Society granted for life.
 *
 * A non-billing tier is exempt outright: there is no renewal to miss. Read from
 * the tier price (lib/membership-tiers.ts), never a stored per-member flag
 * (migration 0124).
 */
type Candidate = {
  id: string;
  memberId: string;
  /** The shown name (`nameOf`); absent, the pair stands in. */
  fullName?: string | null;
  first: string;
  last: string;
  /** Where the notice goes. Selected by the run rather than re-read afterwards,
   *  so the email is addressed to the person the audit line names. */
  email: string;
  /** The tier that ended, for the notice's facts panel. Nullable only because the
   *  join is a LEFT one (the same shape the price above is read through). */
  tier: string | null;
  endsAt: Date | null;
  pricePennies: number | null;
  subscriptionId: string | null;
};
type Verdict = "lapse" | "noEndDate" | "withinGrace" | "exempt" | "awaitingWelcome";

/** Only what the verdict actually reads. The lapse run and the preview select
 *  different columns for their own reasons, and neither should have to carry a
 *  column it does not use just to satisfy this signature. */
type Judgeable = { endsAt: Date | null; pricePennies: number | null };

export function verdictFor(c: Judgeable, now: Date, graceDays: number): Verdict {
  if (tierNeverExpires(c.pricePennies)) return "exempt";
  if (!c.endsAt) return "noEndDate";
  const dueAt = new Date(c.endsAt.getTime() + graceDays * 24 * 3600 * 1000);
  return now >= dueAt ? "lapse" : "withinGrace";
}

/**
 * `verdictFor`, with the cut-over welcome (services/welcome-gate.ts): nothing
 * lapses before the member's welcome has gone, and a period that ended before
 * the welcome is given its grace from the welcome instead, so a member who
 * could not sign in to renew gets the same 30 days as anyone else.
 */
function verdictAfterWelcome(c: Judgeable & { memberId: string }, gate: WelcomeGate, now: Date, graceDays: number): Verdict {
  if (gate.awaiting(c.memberId)) return tierNeverExpires(c.pricePennies) ? "exempt" : "awaitingWelcome";
  const welcomed = gate.welcomedAt(c.memberId);
  const graceFrom = c.endsAt && welcomed && welcomed > c.endsAt ? welcomed : c.endsAt;
  return verdictFor({ endsAt: graceFrom, pricePennies: c.pricePennies }, now, graceDays);
}

// ── Telling them it happened ─────────────────────────────────────────────────
//
// Sent and guarded by the renewal reminders' own `deliverReminder` and
// `alreadySent` (services/renewal-reminders.ts): the send goes through
// `sendSystemEmail`, so the office can reword it; a `member_communications` row
// is both the timeline entry and the once-only key; and sending self-gates on
// email being live.

/**
 * What one run's notices did — the same shape the reminders job reports per kind,
 * so an operator reading either log is reading the same fields.
 */
export type LapseNoticeResult = {
  /** False while the SES keys are unset: nothing attempted, nothing logged. */
  emailLive: boolean;
  /** How many were owed a notice. */
  due: number;
  /** Delivered and logged. */
  sent: number;
  /** Attempted, and not sent or not confirmed. One SES did not answer is logged
   *  as not confirmed and not sent again; the others have no row. */
  failed: number;
  /** Of those failed, how many the do-not-email list refused: staff are told. */
  refused?: number;
  /** Given up part way: SES was not answering, and the rest are still owed. */
  stopped?: true;
  /** Owed a notice but never attempted, because email is dormant. */
  skipped: number;
  /** The first sender error of the run, so a log line carries a cause and not
   *  just a count. */
  firstError?: string;
};

const NO_NOTICES: LapseNoticeResult = { emailLive: false, due: 0, sent: 0, failed: 0, skipped: 0 };

/**
 * The once-only key, keyed on the MEMBERSHIP and the date it ran to.
 *
 * Not on the member: somebody who lapses, rejoins two years later and lapses
 * again is a person who should be told twice, and a member-only key would tell
 * them once ever. Not on the membership alone either, because a lapsed record
 * that is renewed and later lapses again keeps its id while `current_period_end`
 * moves — the same reason the renewal reminders put a year in their kinds.
 *
 * 🛑 THE PERIOD END'S UTC DAY, though the email names a London one: the key is
 * matched against rows already written, and reading it another way would tell
 * somebody a second time.
 */
export const lapseNoticeKind = (membershipId: string, endsAt: Date): string => `membership-lapsed:${membershipId}:${endsAt.toISOString().slice(0, 10)}`;

// The way back is /membership, the tiers page — verified against
// src/pages/join.astro, which redirects there for any tier it does not
// recognise, and which deliberately does NOT hold an overdue member back from
// the join form. A `/join?tier=<slug>` link would name the tier they have just
// left, which is the one thing a year of not renewing casts doubt on.
const LAPSE_CTA_PATH = "/membership";

/**
 * Tell the members whose membership this run just ended.
 *
 * 🛑 No limit on how many. The list is dated off each member's own end date
 * plus the grace, and tests/integration/reminders-year.integration.test.ts
 * holds every morning of a simulated year to those dates.
 *
 * Exported so the once-only key can be tested without standing up a lapse run.
 */
export async function notifyLapsed(lapsed: Candidate[]): Promise<LapseNoticeResult> {
  if (lapsed.length === 0) return { ...NO_NOTICES, emailLive: isEmailConfigured() };
  if (!isEmailConfigured()) {
    // Not silent, though it is the beta's ordinary state: with billing live and
    // email dormant this job ends memberships and tells nobody.
    console.log(`[lapse] email is not configured — ${lapsed.length} newly lapsed member(s) were not told. Nothing was logged, so no false history.`);
    return { ...NO_NOTICES, skipped: lapsed.length, due: lapsed.length };
  }

  const owed: { memberId: string; email: string; kind: string; vars: Record<string, string> }[] = [];
  for (const c of lapsed) {
    // Unreachable: `verdictFor` answers "noEndDate" without one. Kept because the
    // notice names this date, and "ran to Invalid Date" is worse than no email.
    if (!c.endsAt) continue;
    const kind = lapseNoticeKind(c.id, c.endsAt);
    owed.push({
      memberId: c.memberId,
      email: c.email,
      kind,
      // "Ran to" names the last day paid for (`lastDayPaidKey`), the record's
      // Paid to.
      vars: { first_name: c.first, tier: c.tier ?? "Membership", date: longDayKey(lastDayPaidKey(c.endsAt)) },
    });
  }
  const due = await unsent(owed);
  if (due.length === 0) return { ...NO_NOTICES, emailLive: true };

  let sent = 0;
  let failed = 0;
  let firstError: string | undefined;
  const run = newSendRun();
  for (const d of due) {
    if (run.stopped) break;
    // `deliverReminder` writes a row for an email somebody received, or one that
    // may have left, which says so ("Not confirmed as sent.").
    const outcome = await deliverReminder(d, { key: "membership-lapsed", vars: d.vars, ctaUrl: `${baseUrl()}${LAPSE_CTA_PATH}` });
    noteOutcome(run, outcome);
    if (outcome.ok) sent += 1;
    else if (!outcome.taken) {
      failed += 1;
      if (!outcome.refused) firstError ??= outcome.error;
    }
  }
  // One line for the batch, carrying the first cause: a line per failure hides
  // the count in the noise.
  if (failed > 0) console.error(`[lapse] ${failed} of ${due.length} membership-ended notices were rejected by the sender — first was "${firstError ?? "on the do-not-email list"}"`);
  await tellStaffOfRefused(run);
  const refused = run.refused.length;
  return { emailLive: true, due: due.length, sent, failed, skipped: 0, ...(firstError ? { firstError } : {}), ...(refused ? { refused } : {}), ...(run.stopped ? { stopped: true as const } : {}) };
}

/**
 * Mark overdue memberships lapsed. Returns what it did and what it declined to
 * do; writes one audit row per member so a status change never appears without
 * a record of what changed it.
 *
 * `now` and `graceDaysOverride` are injectable for the tests.
 */
export async function runLapseMemberships(opts: { now?: Date; graceDaysOverride?: number; force?: boolean } = {}): Promise<LapseReport> {
  const now = opts.now ?? new Date();
  const graceDays = opts.graceDaysOverride ?? MEMBERSHIP_GRACE_DAYS;

  const empty: LapseReport = { lapsed: 0, skipped: { noEndDate: 0, withinGrace: 0, exempt: 0, awaitingWelcome: 0, changedSinceRead: 0, paidAhead: 0 }, graceDays, ranWhileDormant: false, sample: [], notice: NO_NOTICES };

  // See the header: with billing dormant nothing renews, so every membership
  // would eventually be marked lapsed for want of a payment route rather than
  // for want of a member. `force` exists for the tests and for a deliberate
  // manual run at cut-over.
  if (!isStripeConfigured() && !opts.force) {
    console.log("[lapse] Stripe is not configured — skipping. Nothing renews while billing is dormant, so lapsing anyone now would say they left when they didn't.");
    return { ...empty, ranWhileDormant: true };
  }

  // First, so a row that stops this run cannot also stop the earlier ones'.
  const graceCutoff = new Date(now.getTime() - graceDays * 24 * 3600 * 1000);
  // A failure here must not stop tonight's lapses or notices; the job fails
  // afterwards (`runLapseJob`).
  let mandatesNotChecked: string | undefined;
  try {
    await finishLapsedMandates(graceCutoff);
  } catch (err) {
    mandatesNotChecked = err instanceof Error ? err.message : String(err);
    console.error("[lapse] could not check earlier lapses' subscriptions", err);
  }

  const rows = await db
    .select({
      id: memberships.id,
      memberId: members.id,
      fullName: members.fullName,
      first: members.firstName,
      last: members.lastName,
      email: members.email,
      tier: membershipTiers.name,
      endsAt: memberships.currentPeriodEnd,
      endsAtSnapshot: sql<string | null>`${memberships.currentPeriodEnd}::text`,
      pricePennies: membershipTiers.pricePennies,
      subscriptionId: memberships.stripeSubscriptionId,
      failedSubscriptionId: memberships.failedRenewalSubscriptionId,
    })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(and(eq(memberships.status, "active"), sql`${members.deletedAt} is null`));

  const report: LapseReport = { ...empty, ...(mandatesNotChecked ? { mandatesNotChecked } : {}) };
  const toLapse: typeof rows = [];
  const gate = await welcomeGate(rows.map((c) => c.memberId));
  for (const c of rows) {
    const v = verdictAfterWelcome(c, gate, now, graceDays);
    if (v === "lapse") toLapse.push(c);
    else report.skipped[v] += 1;
  }

  const lapsedIds: string[] = [];
  for (const c of toLapse) {
    // A cancelled mandate may still have a paid invoice in flight. Check
    // its payment, but only ever cancel a current mandate.
    const invoiceSubscriptionId = c.subscriptionId ?? c.failedSubscriptionId;
    if (await hasStripePaymentAhead(invoiceSubscriptionId, graceCutoff)) {
      report.skipped.paidAhead += 1;
      continue;
    }
    const subjectLabel = nameOf({ fullName: c.fullName, firstName: c.first, lastName: c.last });
    // Use PostgreSQL's full timestamp precision for the compare-and-set.
    const snapshot = and(
      eq(memberships.id, c.id),
      eq(memberships.memberId, c.memberId),
      sql`${memberships.currentPeriodEnd} is not distinct from ${c.endsAtSnapshot}::timestamptz`,
      sql`${memberships.stripeSubscriptionId} is not distinct from ${c.subscriptionId}::text`,
    );
    const lapsed = await db.transaction(async (tx) => {
      // Settlement can extend the date or adopt a subscription after the scan.
      const [changed] = await tx
        .update(memberships)
        .set({ status: "lapsed", updatedAt: sql`clock_timestamp()` })
        .where(and(snapshot, eq(memberships.status, "active")))
        .returning({ writtenAt: sql<string>`${memberships.updatedAt}::text` });
      if (!changed) return null;
      const auditId = await recordAuditIn(tx, {
        actor: null,
        action: "membership.lapsed",
        subjectId: c.memberId,
        subjectLabel,
        // The subscription is what lets a later run finish the cancel
        // (`finishLapsedMandates`).
        detail: { membershipId: c.id, endedAt: c.endsAtSnapshot, graceDays, ...(c.subscriptionId ? { subscriptionId: c.subscriptionId } : {}) },
      });
      return { ...changed, auditId };
    });
    if (!lapsed) {
      report.skipped.changedSinceRead += 1;
      continue;
    }
    // End only this row's old mandate after recording the lapse. Recheck Stripe
    // for a payment that arrived during the write, and let retries finish.
    const paidAhead = c.subscriptionId
      ? (await cancelMandateForLapsedMembership(c.memberId, c.subscriptionId, graceCutoff)) === "paid_ahead"
      : await hasStripePaymentAhead(c.failedSubscriptionId, graceCutoff);
    if (paidAhead) {
      // Undo this run's write if settlement has yet to handle the payment. The
      // timestamp limits the undo to this lapse even if the row changed twice.
      const replacement = alias(memberships, "replacement");
      await db.transaction(async (tx) => {
        const [restored] = await tx
          .update(memberships)
          .set({ status: "active", updatedAt: sql`clock_timestamp()` })
          .where(and(
            snapshot,
            eq(memberships.status, "lapsed"),
            sql`${memberships.updatedAt} = ${lapsed.writtenAt}::timestamptz`,
            notExists(tx.select({ id: replacement.id }).from(replacement).where(and(eq(replacement.memberId, c.memberId), eq(replacement.status, "active")))),
          ))
          .returning({ id: memberships.id });
        await recordAuditIn(tx, {
          actor: null,
          action: "membership.lapse_payment_confirmed",
          subjectId: c.memberId,
          subjectLabel,
          detail: { lapseAuditId: lapsed.auditId, subscriptionId: invoiceSubscriptionId, restoredActive: Boolean(restored) },
        });
      });
      report.skipped.paidAhead += 1;
      continue;
    }
    lapsedIds.push(c.id);
    report.lapsed += 1;
    if (report.sample.length < SAMPLE_CAP) report.sample.push(subjectLabel);
  }

  // 🛑 After the status writes, never before: a membership must not stay active
  // because SES had a bad night, and an email must never announce an ending that
  // failed to be recorded.
  //
  // 🛑 Tonight's lapses AND the job's lapses of the last few nights: a notice
  // the sender refused, or one a crashed run never reached, is owed until it is
  // logged, and those memberships are no longer active, so the select above
  // never sees them again. `unsent` drops everyone already told.
  report.notice = await notifyLapsed(await recentlyLapsed(now, lapsedIds));

  console.log(
    `[lapse] ${report.lapsed} marked lapsed after ${graceDays} days' grace · skipped ${report.skipped.withinGrace} within grace, ${report.skipped.noEndDate} with no end date, ${report.skipped.exempt} exempt, ${report.skipped.awaitingWelcome} awaiting the welcome` +
      `, ${report.skipped.changedSinceRead} changed during the sweep, ${report.skipped.paidAhead} paid ahead in Stripe · ${describeLapseNotices(report.notice)}`,
  );
  return report;
}

/**
 * Cancel what an earlier run ended and did not cancel: it died in between, or
 * Stripe refused or did not answer. No time limit; each run asks until the
 * subscription is cancelled or gone.
 *
 * 🛑 ONLY A SUBSCRIPTION THE JOB'S OWN LAPSE LINE NAMES, still on that
 * membership, lapsed, on the same end date and the same person (a merge moves
 * the person), who holds no live membership. `cancelOneMandate` keeps the lapse
 * path's own exceptions: a payment ahead, or Stripe still retrying.
 *
 * The `old_mandate_cancelled` line is what stops the asking. A failure is filed
 * once per subscription, however many nights it lasts. An id Stripe has never
 * heard of files nothing and is asked again: a wrong key would answer the same.
 */
async function finishLapsedMandates(graceCutoff: Date): Promise<void> {
  if (!isStripeConfigured()) return;
  const cancelled = alias(auditLog, "mandate_cancelled");
  const subscription = sql<string>`${auditLog.detail}->>'subscriptionId'`;
  const stillOwed = (tx: DbOrTx) => and(
      eq(auditLog.action, "membership.lapsed"),
      eq(memberships.status, "lapsed"),
      sql`(${auditLog.detail}->>'endedAt')::timestamptz = ${memberships.currentPeriodEnd}`,
      sql`${members.deletedAt} is null`,
      // Their own live membership, or anybody's on this subscription.
      notExists(tx.select({ id: memberships.id }).from(memberships).where(and(
        or(eq(memberships.memberId, members.id), eq(memberships.stripeSubscriptionId, subscription)),
        liveMembership(new Date()),
      ))),
    );
  const owed = (tx: DbOrTx) => tx
    .selectDistinct({ subscriptionId: subscription, membershipId: memberships.id, memberId: members.id, fullName: members.fullName, first: members.firstName, last: members.lastName })
    .from(auditLog)
    .innerJoin(members, eq(members.id, auditLog.subjectId))
    .innerJoin(memberships, and(
      eq(memberships.memberId, members.id),
      sql`${memberships.id}::text = ${auditLog.detail}->>'membershipId'`,
      eq(memberships.stripeSubscriptionId, subscription),
    ));

  const pending = await owed(db).where(and(
    stillOwed(db),
    notExists(db.select({ id: cancelled.id }).from(cancelled).where(and(
      eq(cancelled.action, "membership.old_mandate_cancelled"),
      sql`${cancelled.detail}->>'subscriptionId' = ${subscription}`,
    ))),
  ));

  for (const p of pending) {
    try {
      // One transaction, so a second run waits at the lock and then finds the
      // line this one wrote.
      await db.transaction(async (tx) => {
        // In the order a merge locks them.
        const lock = () => tx.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, p.memberId)).orderBy(memberships.id).for("update");
        const filed = async (action: string) => (await tx.select({ id: auditLog.id }).from(auditLog)
          .where(and(eq(auditLog.action, action), sql`${auditLog.detail}->>'subscriptionId' = ${p.subscriptionId}`))
          .limit(1)).length > 0;

        // Asked again under the lock, after Stripe has answered: a renewal or a
        // rejoin may have landed since the list was read.
        const outcome = await cancelOneMandate(p.subscriptionId, graceCutoff, async () => {
          await lock();
          const [still] = await owed(tx).where(and(stillOwed(tx), eq(memberships.id, p.membershipId)));
          return Boolean(still);
        });
        if (outcome.kind === "already_gone" && !outcome.status) {
          console.warn(`[lapse] Stripe has no subscription ${p.subscriptionId}; the next run asks again`);
          return;
        }
        if (outcome.kind !== "cancelled" && outcome.kind !== "already_gone" && outcome.kind !== "failed") return;

        await lock();
        const action = outcome.kind === "failed" ? "membership.old_mandate_not_cancelled" : "membership.old_mandate_cancelled";
        if ((await filed("membership.old_mandate_cancelled")) || (await filed(action))) return;
        await recordAuditIn(tx, {
          actor: null,
          action,
          subjectId: p.memberId,
          subjectLabel: nameOf({ fullName: p.fullName, firstName: p.first, lastName: p.last }),
          detail: {
            subscriptionId: p.subscriptionId,
            context: "lapse",
            // Stripe's word for one that had ended without this run ending it.
            ...(outcome.kind === "already_gone" ? { status: outcome.status } : {}),
            ...(outcome.kind === "failed" ? { error: outcome.detail } : {}),
          },
        });
      });
    } catch (err) {
      console.error(`[lapse] could not finish subscription ${p.subscriptionId}; the next run tries again`, err);
    }
  }
}

/** How many days after the job lapses a membership it keeps trying to send the
 *  notice. A week of SES refusals is an outage someone is already on; past it,
 *  "your membership has ended" is late enough to be news nobody needs. */
export const LAPSE_NOTICE_RETRY_DAYS = 7;

/** Memberships the JOB lapsed this run or within the retry window and still
 *  lapsed, read from its own `membership.lapsed` audit lines, so a membership
 *  staff or an import marked lapsed is never sent the job's notice. */
async function recentlyLapsed(now: Date, lapsedIds: string[]): Promise<Candidate[]> {
  const since = new Date(now.getTime() - LAPSE_NOTICE_RETRY_DAYS * 24 * 3600 * 1000);
  const correction = alias(auditLog, "lapse_correction");
  return db
    .selectDistinct({
      id: memberships.id,
      memberId: members.id,
      fullName: members.fullName,
      first: members.firstName,
      last: members.lastName,
      email: members.email,
      tier: membershipTiers.name,
      endsAt: memberships.currentPeriodEnd,
      pricePennies: membershipTiers.pricePennies,
      subscriptionId: memberships.stripeSubscriptionId,
    })
    .from(auditLog)
    .innerJoin(members, eq(members.id, auditLog.subjectId))
    .innerJoin(memberships, eq(memberships.memberId, members.id))
    .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(
      and(
        eq(auditLog.action, "membership.lapsed"),
        or(gte(auditLog.createdAt, since), inArray(memberships.id, lapsedIds)),
        eq(memberships.status, "lapsed"),
        sql`(${auditLog.detail}->>'endedAt')::timestamptz = ${memberships.currentPeriodEnd}`,
        sql`coalesce(${auditLog.detail}->>'membershipId', ${memberships.id}::text) = ${memberships.id}::text`,
        notExists(db.select({ id: correction.id }).from(correction).where(and(
          eq(correction.subjectId, auditLog.subjectId),
          eq(correction.action, "membership.lapse_payment_confirmed"),
          sql`${correction.detail}->>'lapseAuditId' = ${auditLog.id}::text`,
        ))),
        sql`${members.deletedAt} is null`,
      ),
    );
}

/**
 * The lapse job's run, for the queue: throws when a notice failed, so the job
 * ends `failed` and monitor-daily's nightly-jobs check pages. The queue has no
 * retry (jobs.ts): a notice that certainly did not leave, or was not tried, is
 * sent by the next night's run (`recentlyLapsed`), and one that may have left
 * is never sent again. One the do-not-email list refused does not fail the job:
 * staff have been told.
 */
export async function runLapseJob(opts: Parameters<typeof runLapseMemberships>[0] = {}): Promise<string> {
  // A paid renewal moves a waiting tier change before the lapse run looks at the
  // membership; one that ended without renewing drops its change after it.
  const { applyDueTierMoves, dropEndedTierMoves } = await import("./pending-tier-move.js");
  const applied = await applyDueTierMoves({ now: opts.now });
  const r = await runLapseMemberships(opts);
  const dropped = await dropEndedTierMoves(opts.now);
  const movesNote = applied || dropped ? ` · tier moves ${applied} applied, ${dropped} dropped` : "";
  if (r.ranWhileDormant) return `skipped: billing is not configured${movesNote}`;
  const summary = `${r.lapsed} lapsed · ${describeLapseNotices(r.notice)}${movesNote}`;
  if (r.notice.failed > (r.notice.refused ?? 0)) throw new Error(`[lapse] ${summary} (first refusal: ${r.notice.firstError ?? "unknown"})`);
  if (r.mandatesNotChecked) throw new Error(`[lapse] ${summary} · earlier lapses' subscriptions not checked: ${r.mandatesNotChecked}`);
  return summary;
}

/** One readable clause for the job log — the counterpart of `describeKind` in the
 *  reminders job, so the two daily senders report in the same words. */
export function describeLapseNotices(n: LapseNoticeResult): string {
  if (!n.emailLive) return "notices dormant (email not configured)";
  const failed = n.failed ? `, ${n.failed} failed` : "";
  return `notices ${n.sent}/${n.due}${failed}${n.stopped ? ", stopped early" : ""}`;
}

/** Memberships that WOULD lapse on the next run — for a preview before anyone
 *  switches billing on. Reads the same rule; never writes. */
export async function previewLapseMemberships(opts: { now?: Date; graceDaysOverride?: number } = {}): Promise<{ name: string; endsAt: Date | null; tier: string | null }[]> {
  const now = opts.now ?? new Date();
  const graceDays = opts.graceDaysOverride ?? MEMBERSHIP_GRACE_DAYS;

  const rows = await db
    .select({
      id: memberships.id,
      memberId: members.id,
      fullName: members.fullName,
      first: members.firstName,
      last: members.lastName,
      endsAt: memberships.currentPeriodEnd,
      pricePennies: membershipTiers.pricePennies,
      tier: membershipTiers.name,
    })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(and(eq(memberships.status, "active"), isNotNull(memberships.currentPeriodEnd), lt(memberships.currentPeriodEnd, now), sql`${members.deletedAt} is null`));

  const gate = await welcomeGate(rows.map((r) => r.memberId));
  return rows
    .filter((r) => verdictAfterWelcome(r, gate, now, graceDays) === "lapse")
    .map((r) => ({ name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }), endsAt: r.endsAt, tier: r.tier }));
}
