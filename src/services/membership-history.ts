import { and, eq, gt, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { db } from "../db/client.js";
import { appSettings, memberships, membershipPeriods } from "../db/schema/index.js";
import {
  HEADCOUNT_RULE,
  HISTORY_RANGES,
  coverageNote,
  membershipTenure,
  monthEndInstant,
  monthsInRange,
  reportableMonths,
  type HistoryRangeKey,
} from "../lib/membership-history.js";
import { liveMembership } from "./membership-check.js";

// Recording membership history, and reading it back.
//
// ONE RECONCILER, NOT FIFTEEN HOOKS. `memberships` is written in fifteen places
// across stripe.ts, membership.ts, members.ts and the seed. Calling a
// "recordPeriod()" from each is exactly the drift CLAUDE.md warns about for
// option lists — the sixteenth write site is the one that forgets, and the
// symptom is a membership chart that is quietly wrong rather than an error.
//
// So nothing calls in. This reconciles: it compares who IS a member against who
// has an OPEN period, and opens or closes the difference. Idempotent, so it can
// run nightly, on demand, and twice in a row. Self-healing, so a period missed
// while the job was down is picked up on the next pass rather than lost.
//
// The cost is granularity: a membership that starts and ends between two runs is
// invisible. For a headcount charted by month that is well inside the noise, and
// it buys a recorder that cannot be forgotten.

export type ReconcileResult = { opened: number; closed: number; coverageFrom: Date | null };

/**
 * Bring `membership_periods` into line with `memberships`.
 *
 * Returns what it changed, so the job log says something useful and a test can
 * assert the second run is a no-op.
 */
export async function reconcileMembershipPeriods(now = new Date()): Promise<ReconcileResult> {
  // Who is a member now, and when their current run began.
  //
  // 🛑 `liveMembership(now)`, NOT `status = 'active'`: paid-through counts.
  // Switching auto-renewal off writes `cancelled` on the day of the click,
  // months before the membership ends. Filtering on the status alone would
  // close the period that night with the reason "no longer active", stop
  // tenure accruing time already paid for, and drop the member from the
  // headcount chart from the month they cancelled rather than the month they
  // left. It is the same predicate the gates ask, so the chart and the journal
  // paywall cannot disagree about who was a member in March.
  //
  // Reconciled AS OF `now`, the argument — the reason `liveMembership` takes an
  // instant rather than reading the database clock.
  const active = await db
    .select({ memberId: memberships.memberId, tierId: memberships.tierId, startedAt: memberships.startedAt })
    .from(memberships)
    .where(liveMembership(now));

  const open = await db
    .select({ id: membershipPeriods.id, memberId: membershipPeriods.memberId })
    .from(membershipPeriods)
    .where(isNull(membershipPeriods.endedAt));

  const openByMember = new Map(open.map((p) => [p.memberId, p.id]));
  const activeIds = new Set(active.map((a) => a.memberId));

  // Opened: a member with no open period. 🛑 NOT one whose membership has no
  // start date: dating it from `created_at` (often the import) invented a joining
  // date that then showed as "Member since" and a Joined row. It is opened the
  // night its start is set.
  const toOpen = active.filter((a) => a.startedAt != null && !openByMember.has(a.memberId));
  // Closed: an open period for somebody who is no longer active.
  const toClose = open.filter((p) => !activeIds.has(p.memberId));

  if (toOpen.length > 0) {
    await db.insert(membershipPeriods).values(
      toOpen.map((a) => ({
        memberId: a.memberId,
        tierId: a.tierId,
        // Their run began when the membership says it did — NOT `now`. A member
        // who joined last week and is first seen by tonight's run should date
        // from last week, or the chart records the reconciler's schedule rather
        // than the Society's membership.
        startedAt: a.startedAt!,
        source: "harbour" as const,
      })),
    );
  }

  for (const p of toClose) {
    await db
      .update(membershipPeriods)
      .set({ endedAt: now, endedReason: "no longer active", updatedAt: now })
      .where(eq(membershipPeriods.id, p.id));
  }

  // The first run is what makes any of this reportable, so it stamps the
  // coverage marker. Never moved forward — only the cut-over import moves it
  // BACK, when real history arrives.
  const coverageFrom = await ensureCoverageFrom(now);
  return { opened: toOpen.length, closed: toClose.length, coverageFrom };
}

/**
 * Was this person a member at this instant? `coversInstant`
 * (lib/membership-history.ts) in SQL, half-open, for a list that asks it of
 * every row: the conference tickets report of each place at its booking, the
 * Payments list of each payment at the moment it was made.
 *
 * 🛑 A MEMBER THEN, NOT A MEMBER NOW. Asked of today's memberships, everyone
 * who has lapsed since would move their old payments and places to the
 * non-members' side, and a figure from last year would change for no reason.
 *
 * Both arguments are columns of the outer query, so no Date is interpolated
 * into the template (the ERR_INVALID_ARG_TYPE trap noted in membershipOverTime).
 */
export function memberAtInstant(memberId: AnyPgColumn, instant: AnyPgColumn): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ${membershipPeriods}
    where ${membershipPeriods.memberId} = ${memberId}
      and ${membershipPeriods.startedAt} <= ${instant}
      and (${membershipPeriods.endedAt} is null or ${membershipPeriods.endedAt} > ${instant})
  )`;
}

/** Where the recorded history begins; null before the first run. */
export async function membershipHistoryFrom(): Promise<Date | null> {
  const [row] = await db.select({ from: appSettings.membershipHistoryFrom }).from(appSettings).limit(1);
  return row?.from ?? null;
}

/**
 * Stamp the coverage marker.
 *
 * 🛑 ONLY AN IMPORTED PERIOD MAY PULL THIS BACK, and getting that wrong is how
 * this feature fabricates history. The reconciler dates an open period from
 * `memberships.started_at`, which is when TODAY'S members began — the dev seed
 * has those going back to 1991. Treating the oldest period as the coverage start
 * therefore claimed we could answer for 1991, and the chart duly reported 611
 * members in September 2025: today's members backdated, with everyone who has
 * since left silently missing. An undercount presented as a fact.
 *
 * What Harbour actually knows is when it STARTED WATCHING. That is `now` on the
 * first run and never moves. A `wp-import` period is different: it carries a
 * real observed start and end from WooCommerce, so those — and only those — pull
 * the marker back, which is what makes the cut-over backfill light up 2018
 * without a second step to remember.
 */
async function ensureCoverageFrom(now: Date): Promise<Date | null> {
  const [settings] = await db.select({ id: appSettings.id, from: appSettings.membershipHistoryFrom }).from(appSettings).limit(1);
  if (!settings) return null;
  const [earliestImported] = await db
    .select({ at: sql<Date | null>`min(${membershipPeriods.startedAt})` })
    .from(membershipPeriods)
    .where(eq(membershipPeriods.source, "wp-import"));

  const candidates: Date[] = [];
  if (settings.from) candidates.push(settings.from);
  else candidates.push(now); // first run: we start watching today
  if (earliestImported?.at) candidates.push(new Date(earliestImported.at));

  const next = new Date(Math.min(...candidates.map((d) => d.getTime())));
  if (!settings.from || next.getTime() < settings.from.getTime()) {
    await db.update(appSettings).set({ membershipHistoryFrom: next }).where(eq(appSettings.id, settings.id));
    return next;
  }
  return settings.from;
}

export type HistoryPoint = { month: string; count: number };

/**
 * Members at the end of each month in the range.
 *
 * Counted in SQL rather than by loading every period: one query per month is
 * fine at this size and keeps the rule (`coversInstant`) expressed once — the
 * half-open comparison here is the same one lib/membership-history.ts documents.
 */
export async function membershipOverTime(range: HistoryRangeKey, now = new Date()): Promise<{
  points: HistoryPoint[];
  notes: string[];
  coverageFrom: Date | null;
}> {
  const months = HISTORY_RANGES.find((r) => r.key === range)?.months ?? 12;
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
  const all = monthsInRange(from, now);
  const coverageFrom = await membershipHistoryFrom();
  const reportable = reportableMonths(all, coverageFrom);

  const points: HistoryPoint[] = [];
  for (const m of reportable) {
    const at = monthEndInstant(m);
    const [row] = await db
      .select({ n: sql<number>`count(distinct ${membershipPeriods.memberId})::int` })
      .from(membershipPeriods)
      .where(
        and(
          lte(membershipPeriods.startedAt, at),
          // Half-open: ended_at > instant, or still running. Matches
          // coversInstant(). `gt()` rather than a raw sql`` template: a Date
          // interpolated into a template reaches the driver unserialised and
          // throws ERR_INVALID_ARG_TYPE at query time, not at compile time.
          or(isNull(membershipPeriods.endedAt), gt(membershipPeriods.endedAt, at)),
        ),
      );
    points.push({ month: m, count: row?.n ?? 0 });
  }

  const notes = [HEADCOUNT_RULE];
  const coverage = coverageNote(all, coverageFrom);
  if (coverage) notes.push(coverage);
  return { points, notes, coverageFrom };
}

/**
 * When each person FIRST joined: the earliest start across their whole
 * membership history (`membership_periods`, which the WordPress history import
 * fills back to the first order), else the earliest `memberships.startedAt`.
 *
 * 🛑 NOT THE CURRENT ROW'S `started_at`. The import takes ONE WordPress
 * membership per person (the best one, `import-wp-members.ts`) and a rejoin
 * writes a new row, so that column is when the CURRENT membership began and
 * reads years late for anyone who renewed as a new order. The member's own
 * account page already reads the periods; every "Member since" and "Joined"
 * goes through here so no two screens give a person two dates.
 * `memberIds` omitted = everyone.
 */
export async function firstJoinedByMember(memberIds?: string[]): Promise<Map<string, Date>> {
  if (memberIds && memberIds.length === 0) return new Map();
  const [fromPeriods, fromRows] = await Promise.all([
    db
      .select({ memberId: membershipPeriods.memberId, at: sql<Date>`min(${membershipPeriods.startedAt})` })
      .from(membershipPeriods)
      .where(memberIds ? inArray(membershipPeriods.memberId, memberIds) : undefined)
      .groupBy(membershipPeriods.memberId),
    db
      .select({ memberId: memberships.memberId, at: sql<Date>`min(${memberships.startedAt})` })
      .from(memberships)
      .where(memberIds ? inArray(memberships.memberId, memberIds) : undefined)
      .groupBy(memberships.memberId),
  ]);
  const out = new Map<string, Date>();
  for (const r of [...fromRows, ...fromPeriods]) {
    if (!r.at) continue;
    const at = new Date(r.at);
    const held = out.get(r.memberId);
    if (!held || at < held) out.set(r.memberId, at);
  }
  return out;
}

/**
 * Years actually a member, gaps left out (`membershipTenure`), per person: the
 * ONE figure every "years a member" and "Member for" reads. Null for somebody
 * with no recorded history. `memberIds` omitted = everyone.
 */
export async function memberYearsByMember(now: Date, memberIds?: string[]): Promise<Map<string, number>> {
  if (memberIds && memberIds.length === 0) return new Map();
  const rows = await db
    .select({ memberId: membershipPeriods.memberId, startedAt: membershipPeriods.startedAt, endedAt: membershipPeriods.endedAt })
    .from(membershipPeriods)
    .where(memberIds ? inArray(membershipPeriods.memberId, memberIds) : undefined);
  const by = new Map<string, { startedAt: Date; endedAt: Date | null }[]>();
  for (const r of rows) (by.get(r.memberId) ?? by.set(r.memberId, []).get(r.memberId)!).push(r);
  const out = new Map<string, number>();
  for (const [id, periods] of by) {
    const years = membershipTenure(periods, now).years;
    if (years !== null) out.set(id, years);
  }
  return out;
}
