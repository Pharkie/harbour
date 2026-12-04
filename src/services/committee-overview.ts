import { and, gt, gte, isNotNull, lt, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { db } from "../db/client.js";
import { articleUsageDaily, contributions, memberships, membershipPeriods } from "../db/schema/index.js";
import { INCOME_KINDS, maskCount, maskGroup, maskMoney, type Figure, type IncomeKind, type OverviewData } from "../lib/committee-overview.js";
import { londonDayKey, londonDayRange, shiftDayKey } from "../lib/format.js";
import { moneyKindOf } from "../lib/contributions.js";
import { moduleOn } from "../lib/modules.js";
import { defaultPeriod, monthLabel, monthsBetween } from "../lib/reports.js";
import { assertCan, type Actor } from "./authz.js";
import { FT, PV } from "./journal-stats.js";
import { eventsReport, incomeByMonthAndType, membershipBreakdown } from "./reports.js";

// The Committee overview: the Society's figures as totals and trends, for an
// officer who leads rather than administers (docs/roles.md).
//
// 🛑 NO PERSON LEAVES THIS FILE. Every query here counts or sums; no row, name,
// email, id or link of a person is selected, and every count of 1 to 4 is
// withheld as it is built (lib/committee-overview.ts), so the screen, the API
// and anything else that reads this are small-number-safe by construction.
// A new figure is a count or a sum, masked here, or it does not belong.

const londonMonth = (col: AnyPgColumn) => sql<string>`to_char(${col} at time zone 'Europe/London', 'YYYY-MM')`;

const RENEWAL_WINDOW_DAYS = 60;
// Events from a quarter ago to six months ahead: what has just happened and what is coming.
const EVENTS_BACK_DAYS = 90;
const EVENTS_AHEAD_DAYS = 180;

export async function committeeOverview(actor: Actor, now: Date = new Date()): Promise<OverviewData> {
  assertCan(actor, "reports.committee-overview", "read");

  const period = defaultPeriod(now);
  const months = monthsBetween(period.from, period.to).map((month) => ({ month, label: monthLabel(month) }));
  const { start } = londonDayRange(period.from, period.to);
  const today = londonDayKey(now);

  // ── Members by tier and status ────────────────────────────────────────────
  const breakdown = await membershipBreakdown(now);
  const statuses = [...new Set(breakdown.rows.map((r) => String(r.cells[1])))].sort((a, b) => Number(b === "Active") - Number(a === "Active") || a.localeCompare(b));
  const tiers = [...new Set(breakdown.rows.map((r) => String(r.cells[0])))];
  const countOf = (tier: string, status: string) => breakdown.rows.filter((r) => r.cells[0] === tier && r.cells[1] === status).reduce((a, r) => a + (r.cells[2] as number), 0);
  const perStatus = statuses.map((status) => {
    const tierCounts = tiers.map((t) => countOf(t, status));
    const g = maskGroup(tierCounts);
    return { masked: g.cells, all: g.total };
  });
  const members: OverviewData["members"] = {
    statuses,
    rows: tiers.map((tier, ti) => ({ tier, counts: statuses.map((_, si) => perStatus[si]!.masked[ti]!) })),
    all: perStatus.map((p) => p.all),
  };

  // ── Renewals due in the next 60 days ──────────────────────────────────────
  const [due] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(memberships)
    .where(and(sql`${memberships.status} = 'active'`, isNotNull(memberships.currentPeriodEnd), gte(memberships.currentPeriodEnd, now), lt(memberships.currentPeriodEnd, new Date(now.getTime() + RENEWAL_WINDOW_DAYS * 86_400_000))));

  // ── Joins, renewals and lapses per month ──────────────────────────────────
  const joined = await db.select({ month: londonMonth(membershipPeriods.startedAt), n: sql<number>`count(*)::int` }).from(membershipPeriods).where(gte(membershipPeriods.startedAt, start)).groupBy(sql`1`);
  const lapsed = await db
    .select({ month: londonMonth(membershipPeriods.endedAt), n: sql<number>`count(*)::int` })
    .from(membershipPeriods)
    .where(and(isNotNull(membershipPeriods.endedAt), gte(membershipPeriods.endedAt, start)))
    .groupBy(sql`1`);
  // A renewal is a member's second or later membership payment: their first is
  // the join.
  const ranked = db
    .select({ createdAt: contributions.createdAt, rn: sql<number>`row_number() over (partition by ${contributions.memberId} order by ${contributions.createdAt})`.as("rn") })
    .from(contributions)
    .where(and(sql`${contributions.type} = 'subscription'`, sql`${contributions.status} in ('succeeded','refunded')`, isNotNull(contributions.memberId)))
    .as("ranked");
  const renewed = await db
    .select({ month: londonMonth(ranked.createdAt), n: sql<number>`count(*)::int` })
    .from(ranked)
    .where(and(gt(ranked.rn, 1), gte(ranked.createdAt, start)))
    .groupBy(sql`1`);
  const byMonth = (rows: { month: string; n: number }[]) => new Map(rows.map((r) => [r.month, r.n]));
  const [j, r, l] = [byMonth(joined), byMonth(renewed), byMonth(lapsed)];
  const movement = months.map((m) => ({ ...m, joined: maskCount(j.get(m.month) ?? 0), renewed: maskCount(r.get(m.month) ?? 0), lapsed: maskCount(l.get(m.month) ?? 0) }));

  // ── Income per month by kind ──────────────────────────────────────────────
  const cells = new Map<string, { net: number; payments: number }>();
  for (const row of await incomeByMonthAndType(period)) {
    const kind = moneyKindOf(row.type);
    if (!kind) continue;
    const key = `${row.month}|${kind}`;
    const had = cells.get(key) ?? { net: 0, payments: 0 };
    cells.set(key, { net: had.net + row.net, payments: had.payments + row.payments });
  }
  const income = months.map((m) => {
    const out = {} as Record<IncomeKind, Figure>;
    for (const k of INCOME_KINDS) {
      const c = cells.get(`${m.month}|${k.key}`) ?? { net: 0, payments: 0 };
      out[k.key] = maskMoney(c.net, c.payments);
    }
    return { ...m, ...out };
  });

  // ── Events, recent and upcoming ───────────────────────────────────────────
  const table = await eventsReport({ from: shiftDayKey(today, -EVENTS_BACK_DAYS), to: shiftDayKey(today, EVENTS_AHEAD_DAYS) }, now);
  const events = table.rows.map((row) => {
    return { title: String(row.cells[0]), date: String(row.cells[1]), places: maskCount(row.cells[2] as number), income: maskMoney(row.cells[4] as number, row.payments ?? 0) };
  });

  // ── Journal readership ────────────────────────────────────────────────────
  let journal: OverviewData["journal"] = null;
  if (moduleOn("journal")) {
    const sum = { pageViews: sql<number>`coalesce(sum(${PV}), 0)::int`, fulltextViews: sql<number>`coalesce(sum(${FT}), 0)::int` };
    const [all] = await db.select(sum).from(articleUsageDaily);
    const since = `${period.from}`;
    const [year] = await db.select(sum).from(articleUsageDaily).where(gte(articleUsageDaily.day, since));
    const monthly = await db
      .select({ month: sql<string>`to_char(${articleUsageDaily.day}, 'YYYY-MM')`, fulltextViews: sql<number>`coalesce(sum(${FT}), 0)::int` })
      .from(articleUsageDaily)
      .where(gte(articleUsageDaily.day, since))
      .groupBy(sql`1`);
    const ft = new Map(monthly.map((m) => [m.month, m.fulltextViews]));
    journal = {
      pageViews: all?.pageViews ?? 0,
      fulltextViews: all?.fulltextViews ?? 0,
      last12: { pageViews: year?.pageViews ?? 0, fulltextViews: year?.fulltextViews ?? 0 },
      monthly: months.map((m) => ({ ...m, fulltextViews: ft.get(m.month) ?? 0 })),
    };
  }

  return { asAt: today, members, renewalsDue: maskCount(due?.n ?? 0), movement, income, events, journal };
}
