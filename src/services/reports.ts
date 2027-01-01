import { and, asc, desc, eq, gte, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { db } from "../db/client.js";
import { accreditationSubmissions, contributions, cpdEntries, geocodeCache, giftAidDeclarations, emailCampaigns, emailRecipients, eventRecordingTickets, eventTicketTypes, eventTickets, events, members, membershipTiers, memberships, memberWebsiteChecks } from "../db/schema/index.js";
import {
  canOpenReport,
  contributionTypeLabel,
  defaultPeriod,
  defaultPeriodForward,
  EXTERNAL_REPORTS,
  type ExternalReport,
  monthLabel,
  MONEY_RULE,
  monthsBetween,
  REPORT_DOWNLOADS,
  REPORTS,
  type ReportDef,
  type ReportDownload,
  type ReportFacetGroup,
  type ReportInstrument,
  type ReportKey,
  type ReportRow,
  type ReportSpark,
  type ReportStat,
  type ReportTable,
} from "../lib/reports.js";
import { EQUALITY_MIN_PEOPLE, EQUALITY_ROUNDING, equalityQuestion, SUPPRESSED_LABEL } from "../lib/equality-monitoring.js";
import { isHistoryRange, type HistoryRangeKey } from "../lib/membership-history.js";
import { REG_STATUS_LABEL_STAFF } from "../lib/registration-status.js";
import { equalityAggregate, type EqualityFilter } from "./equality-monitoring.js";
import { currentMembershipFirst, liveMembership } from "./membership-check.js";
import { activeMemberCount } from "./members-list.js";
import { memberAtInstant, membershipOverTime } from "./membership-history.js";
import { lineHasSeat, wpPlaceLines, wpPlacesByEvent } from "./wp-event-places.js";
import { assertCan, ServiceError, type Actor } from "./authz.js";
import { canSeeUkcpRenewals } from "./settings.js";
import { moduleOn } from "../lib/modules.js";
import { UKCP_RENEWALS_OFF } from "../lib/ukcp-renewals.js";
import { giftAidTotals } from "./gift-aid.js";
import { giftAidPennies } from "../lib/gift-aid.js";
import { POSTCODES_IO } from "./geocode.js";
import { ticketTypeOf } from "./event-ticket-type.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";
import { CPD_MIN_ANNUAL } from "../lib/cpd.js";
import { shortDate, shortDayKey } from "../lib/format.js";
import { currentRegistrationYear, dueRoundYear, FIVE_YEAR_INTRODUCED, fiveYearYearsAround, periodLabel, roundDeadline, roundYearDays, UKCP_ROUND_LABELS, UKCP_ROUNDS, type UkcpRound } from "../lib/registration-cycle.js";
import { moneyKindOf } from "../lib/contributions.js";
import { deriveStatus } from "../lib/member-status.js";

import { ENQUIRY_RULE } from "../lib/directory-stats.js";
import { isBroken, linkOutcomeLabel, outcomeFromWebsiteCheck } from "../lib/link-check.js";
import { websiteList } from "../lib/membertext.js";
import { profileCompleteness } from "../lib/profile-completeness.js";
import { EDITABLE_EMAILS } from "../lib/system-email-templates.js";
import { FAILURES_BEFORE_EMAIL } from "../lib/website-check.js";
import { listedInDirectory } from "./directory.js";
import { listingTotals, listingUsage, type ListingUsageRow } from "./directory-stats.js";
import { effectiveCountrySql } from "./home-address.js";
import { UK_CANONICAL } from "../lib/countries.js";
import { NO_COUNTRY } from "../lib/people-filter.js";
import { isPlacedFailure, isUnplaced, NOT_TRIED, placeBreakdown, type PlaceTally, ukNationFromPostcode, NOTHING_TO_PLACE, PLACED_FAILURES, unplacedReason } from "../lib/placed-country.js";
import { isPlaceable } from "../lib/work-locations.js";
import { londonDayKey, londonDayRange, londonLocalToUtc } from "../lib/format.js";
import { nameOf } from "../lib/member-name.js";
import { zoomConnectedCol } from "./event-attendance-sql.js";

// Reports read across the ledger and the membership. Each report names the
// capabilities it shows (`needs`, lib/reports.ts) and we authorize against THOSE,
// from the one table the rest of the admin asks (lib/capabilities.ts), so there's
// no second permission model to keep in step — an events admin can't be shown
// the society's income by accident.

export type Period = { from: string; to: string };

/** Last day of a `YYYY-MM`, so a month row drills to that month exactly. */
function monthEnd(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, m ?? 1, 0)).toISOString().slice(0, 10);
}

/** Reports this actor may see at all — drives the section's nav and index. */
export async function visibleReports(actor: Actor): Promise<ReportDef[]> {
  const ukcp = await canSeeUkcpRenewals(actor);
  return Object.values(REPORTS)
    .filter((r) => canOpenReport(actor, r) && (ukcp || !r.ukcpRenewals))
    .map((r) => (!ukcp && r.summaryWithoutRenewals ? { ...r, summary: r.summaryWithoutRenewals } : r));
}

/** The bespoke-page reports (journal readership, the donations ledger), filtered by
 *  the same rule as the generic ones. */
export function visibleExternalReports(actor: Actor): ExternalReport[] {
  return EXTERNAL_REPORTS.filter((r) => canOpenReport(actor, r));
}

/** The straight downloads (the newsletter postal list), by the same rule. */
export function visibleDownloads(actor: Actor): ReportDownload[] {
  return REPORT_DOWNLOADS.filter((r) => canOpenReport(actor, r));
}

/**
 * Headline figures for the bespoke-page reports, so their index cards carry a
 * number like every other card rather than a sentence.
 *
 * Keyed by the external report's string key, separate from `reportsOverview`
 * because that one is a `Record<ReportKey, …>` over a closed union these are
 * deliberately not in. Only the reports that HAVE a cheap count appear;
 * journal readership and the payments ledger both want a period to mean
 * anything, so their cards carry their summary instead.
 */
export async function externalReportsOverview(actor: Actor): Promise<Record<string, ReportStat[]>> {
  const visible = visibleExternalReports(actor);
  const out: Record<string, ReportStat[]> = {};
  if (visible.some((r) => r.key === "broken-links")) {
    const { brokenLinkCounts } = await import("./content-links.js");
    const counts = await brokenLinkCounts(actor);
    out["broken-links"] = [
      { label: "Need attention", value: counts.attention, kind: "number" },
      { label: "Broken", value: counts.broken, kind: "number" },
    ];
  }
  return out;
}

/** Parse a caller-supplied range; the fallback direction is per-report (renewals
 *  looks forward, everything else back). */
export function resolvePeriod(input: Partial<Period> | undefined, now: Date, direction: "back" | "forward" = "back"): Period {
  const fallback = direction === "forward" ? defaultPeriodForward(now) : defaultPeriod(now);
  // Shape AND validity: "2026-13-40" matches the regex but round-trips to an
  // Invalid Date, which would 500 the query instead of falling back.
  const ok = (s: string | undefined): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(`${s}T00:00:00Z`).getTime());
  const from = ok(input?.from) ? input.from : fallback.from;
  const to = ok(input?.to) ? input.to : fallback.to;
  // A backwards range would silently return nothing, which reads as "no sales"
  // rather than "you typed the dates the wrong way round".
  return from <= to ? { from, to } : { from: to, to: from };
}

/**
 * A period's `from`/`to` as the UTC instants that bound it — LONDON days, via the
 * one helper in lib/format.ts, so every report draws its boundary in the same
 * place. See `londonDayRange` for why it is London and why the end is exclusive.
 */
const bounds = (period: Period): { start: Date; endExclusive: Date } => londonDayRange(period.from, period.to);

/**
 * The London month a timestamp falls in, for a `group by`.
 *
 * 🛑 THE SAME ZONE AS `bounds`, AND THAT IS THE POINT. A UTC month beside a
 * London bound would be wrong: a 00:30 BST payment on 1 July inside a July
 * period would group into "2026-06", which `monthsBetween` does not produce,
 * so the table would carry a row the trend chart has no bar for.
 */
const londonMonth = (col: AnyPgColumn): SQL<string> => sql<string>`to_char(${col} at time zone 'Europe/London', 'YYYY-MM')`;

/**
 * The headline figures for each report, keyed by report — the index shows them ON
 * the report's own card rather than as a separate panel.
 *
 * One card per report, carrying its own numbers: a tile grid beside the report
 * cards would be two routes to the same page ("Active members" and "Membership
 * breakdown" are the same destination) with no way to tell them apart.
 *
 * Still assembled from the reports' own stats rather than fresh queries: an overview
 * that computes its own numbers eventually contradicts the report it links to.
 *
 * Only reports this actor can open contribute, so it can't leak the income to a role
 * that isn't allowed to see Sales.
 */
export async function reportsOverview(actor: Actor, now: Date = new Date()): Promise<Partial<Record<ReportKey, ReportStat[]>>> {
  return (await reportsIndexFigures(actor, now)).overview;
}

/**
 * The index's figures: each card's headline stats and, where its report has a
 * series, a sparkline of it. Both from the reports' own tables, run once.
 *
 * The Membership card is the breakdown's, but its line is the headcount from
 * Membership over time: the same active members, month by month.
 */
export async function reportsIndexFigures(
  actor: Actor,
  now: Date = new Date(),
): Promise<{ overview: Partial<Record<ReportKey, ReportStat[]>>; sparks: Partial<Record<ReportKey, ReportSpark>> }> {
  const visible = await visibleReports(actor);
  const tables = await Promise.all(visible.map((def) => runReport(actor, def.key, { now })));
  const sparks: Partial<Record<ReportKey, ReportSpark>> = {};
  for (const t of tables) {
    const spark = sparkOf(t);
    if (spark) sparks[t.key] = spark;
  }
  if (sparks["membership-over-time"]) sparks["membership-breakdown"] = sparks["membership-over-time"];
  return { overview: Object.fromEntries(tables.map((t) => [t.key, (t.stats ?? []).slice(0, 3)])), sparks };
}

/** A table's series as one line: its trend, or its chart's columns summed. */
function sparkOf(t: ReportTable): ReportSpark | undefined {
  if (t.trend && t.trend.length > 1) return { label: `${t.title}, month by month`, values: t.trend.map((p) => p.value), kind: t.trend[0]!.kind };
  if (t.chart && t.chart.labels.length > 1) {
    const values = t.chart.labels.map((_, i) => t.chart!.series.reduce((a, s) => a + (s.values[i] ?? 0), 0));
    return { label: t.chart.title, values, kind: t.chart.kind };
  }
  return undefined;
}

export async function runReport(
  actor: Actor,
  key: ReportKey,
  opts: { period?: Partial<Period>; now?: Date; range?: HistoryRangeKey; filter?: EqualityFilter; approvedIn?: readonly string[] } = {},
): Promise<ReportTable> {
  const def = REPORTS[key];
  // The same answer as `canOpenReport`, asked through the gate that throws.
  // A module that is off here: absent for everyone, before who is asking.
  if (!moduleOn(def.module)) throw new ServiceError("not_found", "Not found.");
  for (const cap of def.needs) assertCan(actor, cap, "read");
  if (def.ukcpRenewals && !(await canSeeUkcpRenewals(actor))) throw new ServiceError("not_found", UKCP_RENEWALS_OFF);
  const now = opts.now ?? new Date();

  if (key === "sales") return salesReport(resolvePeriod(opts.period, now));
  if (key === "membership-breakdown") return membershipBreakdown(now);
  if (key === "equality-monitoring") return equalityMonitoringReport(opts.filter ?? {});
  if (key === "membership-over-time") return membershipOverTimeReport(opts.range, now);
  if (key === "renewals-due") return renewalsDue(resolvePeriod(opts.period, now, "forward"), now);
  if (key === "events") return eventsReport(resolvePeriod(opts.period, now), now);
  if (key === "email-campaigns") return emailCampaignsReport(resolvePeriod(opts.period, now));
  if (key === "cpd") return cpdReport(now);
  if (key === "ukcp-register") return ukcpRegisterReport(now, opts.approvedIn ?? [], await canSeeUkcpRenewals(actor));
  if (key === "gift-aid") return giftAidReport(actor);
  if (key === "donations-by-place") return donationsByPlace(resolvePeriod(opts.period, now));
  if (key === "directory-listings") return directoryListingsReport(resolvePeriod(opts.period, now));
  if (key === "directory-broken-links") return directoryBrokenLinksReport(now);
  if (key === "unplaced-addresses") return unplacedAddressesReport(now);
  if (key === "conference-tickets") return conferenceTicketsReport();
  return membersByCountry(now);
}

// ── Sales ────────────────────────────────────────────────────────────────────

/** A money-list drill for one contribution type over one period: the rows the
 *  report row counted, filtered to the same kind and the same dates. Undefined
 *  for a type this build has no kind for, because a link that lands on an
 *  unfiltered list is worse than no link. */
function drillToMoney(type: string, from: string, to: string): { to: "donations"; params: Record<string, string> } | undefined {
  const kind = moneyKindOf(type);
  return kind ? { to: "donations", params: { from, to, kind } } : undefined;
}

// The money rule (lib/reports.ts MONEY_RULE) in SQL, once, for Sales:
//   gross   = everything that settled, INCLUDING rows later refunded
//   refunds = what actually went back (Stripe's figure — can be partial)
// Summing only `succeeded` would quietly drop refunded rows from gross and so
// overstate nothing but understate the refund column to zero.
const MONEY_SETTLED = sql`${contributions.status} in ('succeeded','refunded')`;
const MONEY_GROSS = sql<number>`coalesce(sum(${contributions.amountPennies}), 0)::int`;
const MONEY_REFUNDED = sql<number>`coalesce(sum(coalesce(${contributions.refundAmountPennies}, 0)), 0)::int`;

/**
 * Net income per month per contribution type over a period, with how many
 * payments made each cell: Sales' own figures (the money rule, London months),
 * for a reader who is shown totals and never a payment (the Committee overview).
 */
export async function incomeByMonthAndType(period: Period): Promise<{ month: string; type: string; net: number; payments: number }[]> {
  const { start, endExclusive } = bounds(period);
  const rows = await db
    .select({ month: londonMonth(contributions.createdAt), type: contributions.type, gross: MONEY_GROSS, refunded: MONEY_REFUNDED, count: sql<number>`count(*)::int` })
    .from(contributions)
    .where(and(MONEY_SETTLED, gte(contributions.createdAt, start), lt(contributions.createdAt, endExclusive)))
    .groupBy(sql`1`, contributions.type);
  return rows.map((r) => ({ month: r.month, type: r.type, net: r.gross - r.refunded, payments: r.count }));
}

/**
 * Income by type over the period, largest first, each broken down by month;
 * net of refunds.
 *
 * Totals the `contributions` ledger, which types every payment, by type. A
 * type's row is its months summed, and its months are subrows, so the totals
 * are the type rows and cannot disagree with the months.
 */
async function salesReport(period: Period): Promise<ReportTable> {
  const { start, endExclusive } = bounds(period);
  const rows = await db
    .select({
      month: londonMonth(contributions.createdAt),
      type: contributions.type,
      gross: MONEY_GROSS,
      refunded: MONEY_REFUNDED,
      count: sql<number>`count(*)::int`,
    })
    .from(contributions)
    .where(and(MONEY_SETTLED, gte(contributions.createdAt, start), lt(contributions.createdAt, endExclusive)))
    .groupBy(sql`1`, contributions.type)
    .orderBy(sql`1 desc`, contributions.type);

  // Net per month, for the headline figures and the trend bars. Built from the same
  // rows the table shows, so the chart can't tell a different story to the numbers.
  const byMonth = new Map<string, number>();
  for (const r of rows) byMonth.set(r.month, (byMonth.get(r.month) ?? 0) + (r.gross - r.refunded));
  // Every month in the period, not just the ones with income — a chart that skips
  // September reads as if September didn't happen.
  const months: [string, number][] = monthsBetween(period.from, period.to).map((m) => [m, byMonth.get(m) ?? 0]);
  const netTotal = rows.reduce((a, r) => a + (r.gross - r.refunded), 0);
  const best = months.reduce<[string, number] | null>((acc, m) => (acc && acc[1] >= m[1] ? acc : m), null);

  const table: ReportTable = {
    key: "sales",
    title: REPORTS.sales.title,
    period,
    groupFirstColumn: true,
    stackOnPhone: true,
    stats: [
      { label: "Net income", value: netTotal, kind: "money", hint: "After refunds, over the period" },
      { label: "Payments", value: rows.reduce((a, r) => a + r.count, 0), kind: "number", hint: "Settled transactions" },
      { label: "Best month", value: best?.[1] ?? 0, kind: "money", hint: best ? monthLabel(best[0]) : "No income yet" },
      { label: "Refunded", value: rows.reduce((a, r) => a + r.refunded, 0), kind: "money", hint: "Money returned" },
    ],
    // "Sep", not "September": twelve full names do not fit under twelve bars.
    trend: months.map(([m, v]) => ({ label: monthLabel(m).slice(0, 3), value: v, kind: "money" as const })),
    columns: [
      { key: "type", label: "Type", kind: "text" },
      { key: "month", label: "Month", kind: "text" },
      { key: "count", label: "Payments", kind: "number" },
      { key: "gross", label: "Gross", kind: "money" },
      { key: "refunded", label: "Refunded", kind: "money" },
      { key: "net", label: "Net", kind: "money" },
    ],
    // EVERY row drills: the money list carries all six types behind a kind
    // filter, so a row opens exactly the payments it counted, over the dates it
    // counted them.
    rows: byType(rows).flatMap((t) => [
      {
        cells: [contributionTypeLabel(t.type), "All months", t.count, t.gross, t.refunded, t.gross - t.refunded],
        drill: drillToMoney(t.type, period.from, period.to),
      },
      ...t.months.map((r) => ({
        cells: [contributionTypeLabel(r.type), monthLabel(r.month), r.count, r.gross, r.refunded, r.gross - r.refunded],
        drill: drillToMoney(r.type, `${r.month}-01`, monthEnd(r.month)),
        subrow: true,
      })),
    ]),
    totals: [
      "Total",
      "",
      rows.reduce((a, r) => a + r.count, 0),
      rows.reduce((a, r) => a + r.gross, 0),
      rows.reduce((a, r) => a + r.refunded, 0),
      rows.reduce((a, r) => a + (r.gross - r.refunded), 0),
    ],
    notes: [MONEY_RULE],
  };

  // Money the society still holds but has already agreed to give back. It sits in
  // `net` — correctly, since it hasn't left the bank — but a finance report that
  // doesn't mention it invites someone to treat it as income.
  const [owed] = await db
    .select({ n: sql<number>`count(*)::int`, pennies: sql<number>`coalesce(sum(${contributions.amountPennies}), 0)::int` })
    .from(contributions)
    .where(and(isNotNull(contributions.refundNote), sql`${contributions.status} = 'succeeded'`));
  if (owed && owed.n > 0) {
    table.notes?.push(
      `${owed.n} payment${owed.n === 1 ? "" : "s"} (£${(owed.pennies / 100).toFixed(2)}) ${owed.n === 1 ? "is" : "are"} flagged as refund owed or not confirmed (across all time, not just this period). These need attention in Stripe.`,
    );
  }
  return table;
}

type SalesRow = { month: string; type: string; gross: number; refunded: number; count: number };

/** Sales rows summed per type, largest net first, each keeping its months. */
function byType(rows: SalesRow[]): (Omit<SalesRow, "month"> & { months: SalesRow[] })[] {
  const out = new Map<string, Omit<SalesRow, "month"> & { months: SalesRow[] }>();
  for (const r of rows) {
    const t = out.get(r.type) ?? { type: r.type, gross: 0, refunded: 0, count: 0, months: [] };
    t.gross += r.gross;
    t.refunded += r.refunded;
    t.count += r.count;
    t.months.push(r);
    out.set(r.type, t);
  }
  return [...out.values()].sort((a, b) => b.gross - b.refunded - (a.gross - a.refunded));
}

// ── Membership breakdown ─────────────────────────────────────────────────────

/**
 * Members, month by month.
 *
 * Reads `membership_periods`, never `memberships` — the latter holds one row per
 * member describing what they are TODAY, so counting it at a past date returns
 * today's members backdated, with everyone who has since left missing. That
 * undercount looks like a real figure, which is what makes it worth a comment.
 *
 * Months we were not recording for are ABSENT rather than zero, and a note says
 * so; see lib/membership-history.ts.
 */
async function membershipOverTimeReport(range: HistoryRangeKey | undefined, now: Date): Promise<ReportTable> {
  const chosen: HistoryRangeKey = range && isHistoryRange(range) ? range : "12m";
  const { points, notes } = await membershipOverTime(chosen, now);
  const latest = points.at(-1);
  const first = points[0];
  const change = latest && first ? latest.count - first.count : 0;

  return {
    key: "membership-over-time",
    title: REPORTS["membership-over-time"].title,
    stats: [
      { label: "Members now", value: latest?.count ?? 0, kind: "number" },
      // Over the months we can actually show, not over the range asked for —
      // "up 14 since September" is only true if September is on the chart.
      {
        label: first && latest && first.month !== latest.month ? `Change since ${monthLabel(first.month)}` : "Change",
        value: change,
        kind: "number",
      },
      { label: points.length === 1 ? "Month recorded" : "Months recorded", value: points.length, kind: "number" },
    ],
    trend: points.map((p) => ({ label: monthLabel(p.month), value: p.count, kind: "number" as const })),
    trendForm: "line",
    columns: [
      { key: "month", label: "Month", kind: "text" },
      { key: "count", label: "Members", kind: "number" },
      { key: "change", label: "Change", kind: "number" },
    ],
    // The first row's change is null, not 0: we don't know what the month before
    // it held, and a zero there reads as "no change" rather than "no answer".
    rows: points.map((p, i) => ({
      cells: [monthLabel(p.month), p.count, i === 0 ? null : p.count - points[i - 1]!.count],
    })),
    notes,
  };
}

/** Tier × status counts. */
export async function membershipBreakdown(now: Date): Promise<ReportTable> {
  // `live` is the predicate every other member gate uses, not a hand-copy.
  const live = sql<boolean>`(${liveMembership(now)})`;
  // 🛑 ONE ROW PER PERSON, their CURRENT membership (`currentMembershipFirst`,
  // as People reads it), erased people left out. The table, the card and the
  // Committee overview therefore count the same people as `activeMemberCount`:
  // a person with two live rows is one, an archived person is not Active.
  const perPerson = await db
    .selectDistinctOn([memberships.memberId], {
      tier: membershipTiers.name,
      slug: membershipTiers.slug,
      status: memberships.status,
      live,
      // The FILING axis, joined in for the stat row below. Membership status and
      // filing state are two different questions (design Rev B §33).
      filingState: members.filingState,
    })
    .from(memberships)
    .innerJoin(membershipTiers, sql`${membershipTiers.id} = ${memberships.tierId}`)
    .innerJoin(members, sql`${members.id} = ${memberships.memberId}`)
    .where(isNull(members.deletedAt))
    .orderBy(memberships.memberId, currentMembershipFirst(now));
  // An archived person is never Active, whatever their row says; the rest are
  // counted per group, so each row keeps its `count`.
  const tally = new Map<string, (typeof perPerson)[number] & { count: number }>();
  for (const r of perPerson) {
    const isLive = r.live === true && r.filingState !== "archived";
    const key = `${r.tier}|${r.status}|${isLive}|${r.filingState}`;
    const held = tally.get(key);
    if (held) held.count += 1;
    else tally.set(key, { ...r, live: isLive, count: 1 });
  }
  const rows = [...tally.values()];

  // Aggregate on the DISPLAYED status, not the raw one. `deriveStatus` maps both
  // `lapsed` and `cancelled` to "Former member", so grouping by the raw enum and
  // then rendering the derived label produced two identical-looking "Former member"
  // rows per tier — the reader has no way to tell what distinguishes them, and the
  // honest answer is that nothing visible does. `live` carries the date half the
  // grouping lost: a live row is "Active" whatever the stored status says.
  const byTierStatus = new Map<string, { tier: string; slug: string; status: string; count: number }>();
  for (const r of rows) {
    const status = r.live ? "Active" : r.status === "pending" ? "Pending" : "Former member";
    const key = `${r.tier}|${status}`;
    const seen = byTierStatus.get(key);
    if (seen) seen.count += r.count;
    else byTierStatus.set(key, { tier: r.tier, slug: r.slug, status, count: r.count });
  }
  const grouped: ReportRow[] = [...byTierStatus.values()]
    .sort((a, b) => a.tier.localeCompare(b.tier) || a.status.localeCompare(b.status))
    .map((r) => {
      // Drill with the values the People list actually filters on — its DISPLAY
      // status and the tier's SLUG, so the row count and the filtered list agree
      // by construction.
      //
      // 🛑 EVERY ROW IS CLICKABLE. The row exists because the tier has members, and
      // the slug it was grouped by is the filter that finds them, so there is
      // nothing in between to fail: a tier added to the table (which costs no
      // migration) is a row you can open, not only read.
      return {
        cells: [r.tier, r.status, r.count] as (string | number | null)[],
        drill: { to: "people" as const, params: { status: r.status, tier: r.slug } },
      };
    });

  const sum = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).reduce((a, r) => a + r.count, 0);
  const isFormer = (r: (typeof rows)[number]) => !r.live && (r.status === "lapsed" || r.status === "cancelled");

  // 🛑 ONE DEFINITION OF ACTIVE: the function the public figure and People use.
  // The rows above count the same people, so card and table agree.
  const active = await activeMemberCount(now);
  const pending = sum((r) => r.status === "pending");
  // Design Rev B §38 splits "Former members" into the two populations doing
  // different work: one is a queue of renewals to chase, the other is filing
  // that is already done. Collapsing them would hide the gap the auto-archive
  // job exists to fill.
  const lapsedNotArchived = sum((r) => isFormer(r) && r.filingState !== "archived");
  const archived = sum((r) => r.filingState === "archived");

  // The active members by tier, drawn above the table: the one comparison
  // the rows make hard to read, because each tier's Active row sits among its
  // other statuses. Built from the same rows, so the picture and the figures
  // cannot disagree.
  const activeByTier = [...byTierStatus.values()].filter((r) => r.status === "Active").sort((a, b) => b.count - a.count);
  const activeTotal = activeByTier.reduce((a, r) => a + r.count, 0);
  if (grouped[0]) grouped[0] = { ...grouped[0], anchor: "breakdown-figures" };
  const instruments: ReportInstrument[] = activeByTier.length > 0
    ? [{ key: "active-by-tier", label: "Active members by tier", segments: activeByTier.map((r) => ({ label: r.tier, value: r.count, percent: activeTotal > 0 ? Math.round((r.count / activeTotal) * 100) : 0 })), withheldGroups: 0, anchor: "breakdown-figures" }]
    : [];

  return {
    key: "membership-breakdown",
    title: REPORTS["membership-breakdown"].title,
    groupFirstColumn: true,
    instruments,
    stats: [
      { label: "Active members", value: active, kind: "number", hint: "Members in the strict sense" },
      { label: "Pending", value: pending, kind: "number", hint: "Joined, not yet active" },
      // "Former members", NOT "Former members, not archived": the rows are
      // mutually exclusive and Archived is the very next one, so the qualifier
      // would do no work and read as a definition rather than a label. Not
      // "Lapsed" either: the same people read "Former member" as their status
      // everywhere else. See FILING_LABEL in lib/filing.ts.
      { label: "Former members", value: lapsedNotArchived, kind: "number", hint: "Membership ended and not yet filed away: renewals to chase" },
      { label: "Archived", value: archived, kind: "number", hint: "Filed away. The record is kept in full and is still searchable by staff" },
    ],
    columns: [
      { key: "tier", label: "Tier", kind: "text" },
      { key: "status", label: "Status", kind: "text" },
      { key: "count", label: "Members", kind: "number" },
    ],
    rows: grouped,
    totals: ["Total", "", grouped.reduce((a, r) => a + (r.cells[2] as number), 0)],
    notes: [
      // "Members" means people holding a membership row of any status, so the total
      // is larger than the active membership. Saying so beats someone quoting the
      // wrong number at Exco. 'Active' (the display status) rather than 'active'
      // (the stored enum): a cancelled membership paid through to a future date
      // sits in the Active rows, and quoting the enum here would deny that.
      "Counts every person with a membership, including lapsed and cancelled. Only 'Active' rows are members in the strict sense.",
    ],
  };
}

// ── Equality monitoring ──────────────────────────────────────────────────────

/**
 * The aggregate, and the ONLY thing in Harbour permitted to read
 * `equality_responses` (design §79 rule 07). Not a facet, not a segment, not a
 * saved view, not anything on a member record.
 *
 * 🛑 THE SUPPRESSION HAPPENS IN THE SERVICE, NOT HERE AND NOT IN THE VIEW. The
 * raw counts never leave `equalityAggregate`, so the CSV, the print view and the
 * screen are all suppressed by construction rather than by three separate
 * pieces of remembering. See the second-pass rule there: hiding one small cell
 * beside a published total just tells you what it was.
 */
async function equalityMonitoringReport(filter: EqualityFilter): Promise<ReportTable> {
  const agg = await equalityAggregate(undefined, filter);

  // The filter panel: the only way out of a view that has been narrowed past
  // the floor. Empty until the whole cycle reaches it.
  const facets: ReportFacetGroup[] = agg.facets.map((g) => ({
    key: g.key,
    label: g.label,
    options: g.options.map((o) => ({ value: o.value, label: o.value, count: o.count, selected: o.selected })),
  }));

  const base = {
    key: "equality-monitoring" as const,
    title: REPORTS["equality-monitoring"].title,
    facets,
  };

  // What people typed beside a question's "another …" option, under the box's
  // own label and with no count. Not a chart: free text is a list.
  const typedRows = (question?: string): ReportRow[] =>
    agg.typed.filter((t) => !question || t.question === question).flatMap((t) => t.answers.map((text) => ({ cells: [t.label, text, null] })));

  // 🛑 NO FIGURES AT ALL, NOT SUPPRESSED CELLS AND NOT A COUNT.
  // A response count beside a table of blanks is the same disclosure as the
  // table, one level up: the filter names the slice, so the count names how many
  // people are in it.
  if (!agg.reportable) {
    const typed = typedRows();
    return {
      ...base,
      groupFirstColumn: true,
      columns: typed.length ? [{ key: "question", label: "Question", kind: "text" }, { key: "answer", label: "Answer", kind: "text" }] : [],
      rows: typed.map((r) => ({ cells: r.cells.slice(0, 2) })),
      withheld: `Not showing fewer than ${EQUALITY_MIN_PEOPLE} people.`,
    };
  }

  const rows: ReportRow[] = [];
  const instruments: ReportInstrument[] = [];
  for (const b of agg.breakdowns) {
    const anchor = `answers-${b.key}`;
    b.cells.forEach((cell, i) => {
      rows.push({
        cells: [b.question, cell.label, cell.suppressed ? SUPPRESSED_LABEL : cell.count],
        ...(i === 0 ? { anchor } : {}),
      });
    });
    rows.push(...typedRows(b.key));

    // 🛑 THE CHART IS THE PUBLISHED CELLS AND NOTHING ELSE. A suppressed cell is
    // not a segment, and the bar is scaled to the segments it has rather than to
    // the question's answered total: a bar scaled to the total would leave a gap
    // exactly the width of the hidden cells, and a gap is a number. A zero is
    // left out too, because a segment of no width is not a segment.
    const segments = b.cells
      .filter((c) => !c.suppressed && (c.count ?? 0) > 0)
      // The share is of the RESPONSES IN VIEW, not of this question's published
      // cells. That denominator is on the screen, it is the same for every
      // question, and it does not move when a group is withheld — so the rows
      // simply do not sum to a hundred, which is already true of a question
      // people are free to skip.
      .map((c) => ({ label: c.label, value: c.count ?? 0, percent: Math.round(((c.count ?? 0) / Math.max(1, agg.responses ?? 1)) * 100) }))
      .sort((x, y) => y.value - x.value);
    if (segments.length > 0) {
      instruments.push({
        key: b.key,
        label: equalityQuestion(b.key).short,
        segments,
        withheldGroups: b.cells.filter((c) => c.suppressed).length,
        anchor,
      });
    }
  }

  // 🛑 NO DRILL, AND THERE NEVER CAN BE ONE. Every other report's rows open the
  // people behind the number; these rows have no people behind them, because the
  // answers carry no member id. A link here would be a promise the schema
  // forbids keeping.
  // ONE tile, not four. Responses, what they are of, and the rate are one piece
  // of information. Unfiltered the denominator is the members
  // asked; under a filter it is the cycle's responses, because the record of who
  // was asked carries none of the stamped details and cannot be filtered.
  const stats: ReportStat[] = [
    agg.filtered
      ? { label: "Responses", value: agg.responses ?? 0, kind: "number", of: agg.cycleResponses, ofLabel: "this cycle" }
      : { label: "Responses", value: agg.responses ?? 0, kind: "number", of: agg.asked, ofLabel: "asked" },
  ];

  // 🛑 NO NOTES. Each would explain a mechanism the screen already shows: that
  // a small group reads "fewer than 10" (the cells say so), that a small view
  // is not drawn (the refusal says so), that the answers are separated from the
  // record (the member was told, on the form). docs/copy-style.md, "don't make
  // me read". The rounding gets four words, in the table's caption.

  return {
    ...base,
    groupFirstColumn: true,
    stats,
    // The Responses tile's own figure; a withheld view returns above without it.
    matching: { count: agg.responses ?? 0, noun: ["response", "responses"] },
    instruments,
    // The one line the rounding gets: where the table starts, and no more than
    // that.
    caption: `Rounded to nearest ${EQUALITY_ROUNDING}`,
    columns: [
      { key: "question", label: "Question", kind: "text" },
      { key: "answer", label: "Answer", kind: "text" },
      { key: "count", label: "People", kind: "text" },
    ],
    rows,
    // No totals row. Adding one would hand back exactly what the suppression is
    // for: a column that sums to the response count lets a reader subtract the
    // visible cells and recover the hidden one.
  };
}


// ── Members by country ───────────────────────────────────────────────────────

/**
 * Members ranked by country, rather than one country at a time.
 *
 * The country is where the address PLACED the member (postcode or town), and
 * what they typed only when nothing placed — `effectiveCountrySql`, the same
 * expression the directory and the People rail use, so this table and the
 * People rail a row drills into count the same people.
 *
 * The United Kingdom is broken down by NATION under its own row — England,
 * Scotland, Wales, Northern Ireland, and "No postcode" for a UK member nothing
 * could place in one — as the second column, with the first column shown once
 * per group exactly as the monthly reports show a month. The nation rows sum
 * to the UK row; the total sums the country rows only.
 */
async function membersByCountry(now: Date): Promise<ReportTable> {
  const rows = await db
    .select({
      country: sql<string>`coalesce(${effectiveCountrySql}, ${NO_COUNTRY})`,
      nation: sql<string | null>`nullif(trim(${members.placedNation}), '')`,
      region: sql<string | null>`nullif(trim(${members.placedRegion}), '')`,
      count: sql<number>`count(*)::int`,
    })
    .from(members)
    // `liveMembership`, not `status = 'active'`: a cancelled membership paid
    // through to a future date is a member, and the drill
    // lands on the People list's Active filter, which says the same.
    .innerJoin(memberships, and(sql`${memberships.memberId} = ${members.id}`, liveMembership(now)))
    .groupBy(sql`1`, sql`2`, sql`3`);

  const byCountry = new Map<string, number>();
  for (const r of rows) byCountry.set(r.country, (byCountry.get(r.country) ?? 0) + r.count);
  const tallies: PlaceTally<number>[] = rows.map((r) => ({ country: r.country, nation: r.nation, region: r.region, value: r.count }));
  const countries = [...byCountry.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = countries.reduce((a, [, n]) => a + n, 0);
  const named = countries.filter(([c]) => c !== NO_COUNTRY);
  const top = named[0];

  // Drills to the People list's Country facet — and, for a nation row, its UK
  // nation facet. The report's "(not given)" bucket and the facet's use the
  // SAME label, so even that row opens the right people. A region row has no
  // drill: the People list has no region filter, and a link that opens a
  // wider list than the row counted is worse than none.
  const drill = (country: string, nation?: string) => ({
    to: "people" as const,
    params: { country, ...(nation ? { nation } : {}), status: "Active" },
  });
  const tableRows: ReportRow[] = countries.flatMap(([country, count]) => [
    { cells: [country, "", count], drill: drill(country) },
    ...placeBreakdown(country, tallies, (a, b) => a + b, (n) => n).map(
      (sub): ReportRow => ({ cells: [country, sub.label, sub.value], ...(sub.nation ? { drill: drill(country, sub.nation) } : {}), subrow: true }),
    ),
  ]);

  return {
    key: "members-by-country",
    title: REPORTS["members-by-country"].title,
    map: { value: "count" },
    stats: [
      { label: "Countries", value: named.length, kind: "number", hint: "With at least one member" },
      { label: "Largest country", value: top?.[1] ?? 0, kind: "number", hint: top ? top[0] : "No addresses yet" },
      { label: "Address missing", value: byCountry.get(NO_COUNTRY) ?? 0, kind: "number", hint: `of ${total} active members` },
    ],
    groupFirstColumn: true,
    columns: [
      { key: "country", label: "Country", kind: "text" },
      { key: "region", label: "Region", kind: "text" },
      { key: "count", label: "Members", kind: "number" },
    ],
    rows: tableRows,
    totals: ["Total", "", total],
    notes: [
      "Active memberships only. Country is where the member's address places them (their postcode, or their town), and only what they typed when nothing places them; '(not given)' means neither.",
      "UK nation comes from the postcode. 'No postcode' is a UK member whose nation nothing could say.",
      "Region is the one the postcode service or the map service names for the address: England's regions, a US state, or the first division of another country.",
    ],
  };
}

// ── Addresses that could not be placed ───────────────────────────────────────

/** The endpoint both Retry controls post to (src/pages/api/reports/unplaced-addresses/retry.ts). */
const RETRY_ENDPOINT = "/api/reports/unplaced-addresses/retry";

/**
 * Who is NOT on the map, and why.
 *
 * Read off the row — `placed_attempted_at` / `placed_failure`, written by
 * every home-address geocode (services/home-address.ts) — so it is right
 * after a save and after a Retry, without anybody keeping a file. Typical
 * rows: Channel Islands postcodes, a nonsense one, plausible UK postcodes the
 * postcode service does not know, and foreign towns Nominatim did not find.
 *
 * Two populations, told apart because the fix is different: an address that
 * COULD place them and did not (a postcode or town — the fix is a correction
 * on the record, or a Retry once the service has caught up), and one with
 * NOTHING to place by (neither — the fix is asking the member). The first is
 * the headline and the People rail's "Not placed"; the second is listed last,
 * with no Retry, because there is nothing to retry.
 *
 * Section `people`: every row is a member and the drill is their record. Active
 * memberships only, like Members by country — a former member's wrong address
 * is not work.
 */
async function unplacedAddressesReport(now: Date): Promise<ReportTable> {
  const rows = await db
    .select({
      id: members.id,
      first: members.firstName,
      last: members.lastName,
      fullName: members.fullName,
      postcode: members.postcode,
      town: members.town,
      country: members.country,
      latitude: members.latitude,
      placedAttemptedAt: members.placedAttemptedAt,
      placedFailure: members.placedFailure,
    })
    .from(members)
    .innerJoin(memberships, and(eq(memberships.memberId, members.id), liveMembership(now)))
    .where(and(isNull(members.deletedAt), isNull(members.latitude)));

  // One row per person: the join can repeat a member holding two live rows.
  const people = [...new Map(rows.map((r) => [r.id, r])).values()];
  // The order the secretary works in: the provider's definite answers first
  // (those are typos to fix), then a service that did not answer, then rows
  // nothing has tried yet, then the members with nothing to place by.
  const rank = (r: (typeof people)[number]): number => {
    if (!isPlaceable(r)) return PLACED_FAILURES.length + 1;
    if (isPlacedFailure(r.placedFailure)) return PLACED_FAILURES.indexOf(r.placedFailure);
    return r.placedAttemptedAt ? PLACED_FAILURES.indexOf("unavailable") : PLACED_FAILURES.length;
  };
  const named = people.map((r) => ({ ...r, name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }), reason: unplacedReason(r), rank: rank(r) }));
  named.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));

  const unplaced = named.filter((r) => isUnplaced(r));
  const nothing = named.filter((r) => !isPlaceable(r));
  // Every lookup since midnight, London time, across the register — saves
  // included, because a save IS a lookup. The number that says "Retry all
  // ran": it moves while the job runs and the rows fill in behind it.
  const dayStart = londonLocalToUtc(`${londonDayKey(now)}T00:00`);
  const [tried] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(members)
    .where(and(isNull(members.deletedAt), gte(members.placedAttemptedAt, dayStart)));

  return {
    key: "unplaced-addresses",
    title: REPORTS["unplaced-addresses"].title,
    action: unplaced.length > 0 ? { label: "Retry all", busyLabel: "Retrying…", endpoint: RETRY_ENDPOINT, body: { all: true } } : undefined,
    stats: [
      { label: "Not placed", value: unplaced.length, kind: "number", hint: "A postcode or town the services could not place" },
      { label: "Nothing to place", value: nothing.length, kind: "number", hint: "No postcode and no town" },
      { label: "Retried today", value: tried?.n ?? 0, kind: "number", hint: "Lookups since midnight" },
    ],
    columns: [
      { key: "member", label: "Member", kind: "text" },
      { key: "address", label: "Address as typed", kind: "text" },
      { key: "why", label: "Why", kind: "text" },
      { key: "tried", label: "Last tried", kind: "text" },
    ],
    rows: named.map((r) => ({
      cells: [
        r.name,
        [r.town, r.postcode, r.country].map((s) => s?.trim()).filter(Boolean).join(", "),
        r.reason,
        r.placedAttemptedAt ? shortDate(r.placedAttemptedAt) : "",
      ],
      drill: { to: "member" as const, params: { id: r.id } },
      // Nothing to retry for a member with nothing to place by.
      action: isPlaceable(r) ? { label: "Retry", busyLabel: "Retrying…", endpoint: RETRY_ENDPOINT, body: { memberId: r.id } } : undefined,
    })),
    notes: [
      "Active memberships only.",
      // The three words the Why column can say beyond a provider's answer,
      // so a reader meeting "Not tried yet" knows it is a state and not a gap.
      `“${NOT_TRIED}” is an address nothing has looked up; “${NOTHING_TO_PLACE}” is a record with neither postcode nor town.`,
    ],
  };
}

// ── Renewals due ─────────────────────────────────────────────────────────────

/**
 * Who renews when — a LIST of people, not a table of counts.
 *
 * Deliberately different in shape from the other reports, because the question
 * ("what am I chasing this month?") is answered by names and dates, not by a
 * total. The office's job here is the manual renewals: an auto-renewal looks
 * after itself, a manual one is a person who has to be contacted.
 */
async function renewalsDue(period: Period, now: Date): Promise<ReportTable> {
  const { start, endExclusive } = bounds(period);
  const rows = await db
    .select({
      id: members.id,
      fullName: members.fullName,
      first: members.firstName,
      last: members.lastName,
      tierSlug: membershipTiers.slug,
      tierName: membershipTiers.name,
      renewalType: memberships.renewalType,
      currentPeriodEnd: memberships.currentPeriodEnd,
      paymentFailedAt: memberships.paymentFailedAt,
    })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(
      and(
        // `status = 'active'` is CORRECT here, not a missed paid-through case: a
        // cancelled-but-paid-through membership is a member, but it is not DUE —
        // it ends at `cancel_at` unless the member turns renewal back on, and
        // chasing it as a renewal would contradict the choice they just made.
        sql`${memberships.status} = 'active'`,
        isNotNull(memberships.currentPeriodEnd),
        gte(memberships.currentPeriodEnd, start),
        lt(memberships.currentPeriodEnd, endExclusive),
      ),
    )
    .orderBy(memberships.currentPeriodEnd, members.lastName, members.firstName, members.id);

  // A renewal date in the PAST on a still-active membership is overdue, not
  // upcoming. Left unlabelled it reads as a forward schedule, which is how a room
  // full of people end up planning around renewals that have already slipped.
  const overdue = rows.filter((r) => r.currentPeriodEnd != null && r.currentPeriodEnd < now).length;
  const isManual = (r: (typeof rows)[number]) => r.paymentFailedAt != null || r.renewalType === "manual";
  const manual = rows.filter(isManual).length;
  const failing = rows.filter((r) => r.paymentFailedAt != null).length;
  const soon = rows.filter((r) => {
    const d = r.currentPeriodEnd;
    return d != null && d >= now && d.getTime() - now.getTime() <= 30 * 86400000;
  }).length;

  const notes = [
    "Active memberships whose current period ends inside the range. Auto-renewals are listed too, but it's the manual ones that need contacting.",
  ];
  if (overdue > 0) {
    notes.push(`${overdue} of these have a period end in the past and are still marked active: they've slipped rather than being upcoming.`);
  }
  if (failing > 0) {
    // A failing card is a renewal that will NOT happen on its own, so it must not
    // sit silently inside the auto-renewing count.
    notes.push(`${failing} of these have a failing card and won't renew on their own, whatever their renewal type says.`);
  }

  // Renewals per month ahead, auto and manual stacked: the months the office
  // will be busy, and how much of each is chasing by hand. A failing card is
  // manual here, as it is in the table. Every month in the range, so a quiet
  // one shows as quiet rather than missing.
  const months = monthsBetween(period.from, period.to);
  const monthOf = (d: Date) => londonDayKey(d).slice(0, 7);
  const perMonth = (manual: boolean) => months.map((m) => rows.filter((r) => r.currentPeriodEnd && monthOf(r.currentPeriodEnd) === m && isManual(r) === manual).length);
  const chart: ReportTable["chart"] = rows.length > 0
    ? {
        title: "Renewals by month",
        labels: months.map((m) => monthLabel(m).replace(/^([A-Z][a-z]{2})[a-z]+/, "$1")),
        series: [
          { key: "auto", label: "Auto", values: perMonth(false) },
          { key: "manual", label: "Manual", values: perMonth(true) },
        ],
        stacked: true,
        kind: "number",
      }
    : undefined;

  return {
    key: "renewals-due",
    title: REPORTS["renewals-due"].title,
    period,
    ...(chart ? { chart } : {}),
    stats: [
      { label: "Renewals due", value: rows.length, kind: "number", hint: "In the selected range" },
      { label: "Overdue", value: overdue, kind: "number", hint: "Period ended, still active" },
      { label: "Next 30 days", value: soon, kind: "number", hint: "From today" },
      { label: "Manual", value: manual, kind: "number", hint: "Need chasing by hand" },
      { label: "Card failing", value: failing, kind: "number", hint: "Included in Manual" },
    ],
    columns: [
      { key: "member", label: "Member", kind: "text" },
      { key: "tier", label: "Tier", kind: "text" },
      { key: "renews", label: "Renews", kind: "text" },
      { key: "how", label: "Renewal", kind: "text" },
    ],
    rows: rows.map((r) => ({
      cells: [
        nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }),
        r.tierName,
        r.currentPeriodEnd ? `${shortDate(r.currentPeriodEnd)}${r.currentPeriodEnd < now ? " (overdue)" : ""}` : "—",
        r.paymentFailedAt ? "Manual, card failing" : r.renewalType === "manual" ? "Manual" : "Auto",
      ],
      drill: { to: "member" as const, params: { id: r.id } },
    })),
    notes,
  };
}

// ── Events ───────────────────────────────────────────────────────────────────

/**
 * How each event did: tickets, attendance and income.
 *
 * Cancelled tickets are excluded throughout — they hold no seat and, once the
 * refund lands, no money either. Counting them would overstate both numbers, and
 * this is the same exclusion the capacity and booking code applies.
 */
export async function eventsReport(period: Period, now: Date): Promise<ReportTable> {
  const live = sql`${eventTickets.cancelledAt} is null`;
  // Seats and attendance follow the TICKET (a cancelled ticket holds no seat), but
  // money follows the CONTRIBUTION, with the same settled-minus-refunded rule as
  // Sales. Excluding cancelled tickets from the money too would drop cash the
  // society still holds: a cancellation whose refund FAILED (or ran while Stripe
  // was dormant) leaves the payment succeeded and the money in the bank, and
  // Sales counts it.
  const { start, endExclusive } = bounds(period);
  const inRange = and(gte(events.startsAt, start), lt(events.startsAt, endExclusive));
  const over = sql`coalesce(${events.endsAt}, ${events.startsAt}) < ${now.toISOString()}::timestamptz`;
  const counts = await db
    .select({
      id: events.id,
      title: events.title,
      startsAt: events.startsAt,
      tickets: sql<number>`count(${eventTickets.id}) filter (where ${live})::int`,
      // `ticketAttended` (lib/event-attendance.ts) in SQL: a tick, or an
      // untouched place once the event is over, as the attendee list counts it.
      attended: sql<number>`count(${eventTickets.id}) filter (where ${live} and (${eventTickets.attended} or (${eventTickets.attendedAt} is null and ${over} and not ${zoomConnectedCol()})))::int`,
      over: sql<boolean>`${over}`,
    })
    .from(events)
    .leftJoin(eventTickets, eq(eventTickets.eventId, events.id))
    .where(inRange)
    .groupBy(events.id, events.title, events.startsAt, events.endsAt)
    .orderBy(desc(events.startsAt));

  // 🛑 THE MONEY IS SUMMED ONCE PER PAYMENT, NOT ONCE PER SEAT. A booking for
  // three places is one contribution with three seats pointing at it
  // (`bookEvent`), so summing through the seat join would count one £135
  // payment as £405, and its refunds three times. Each event's distinct
  // payments first, then their sum.
  const paidBy = db
    .selectDistinct({ eventId: eventTickets.eventId, contributionId: eventTickets.contributionId })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .where(and(inRange, isNotNull(eventTickets.contributionId)))
    .as("paid_by");
  const money = await db
    .select({
      eventId: paidBy.eventId,
      gross: sql<number>`coalesce(sum(${contributions.amountPennies}) filter (where ${MONEY_SETTLED}), 0)::int`,
      refunded: sql<number>`coalesce(sum(coalesce(${contributions.refundAmountPennies}, 0)) filter (where ${MONEY_SETTLED}), 0)::int`,
      payments: sql<number>`count(*) filter (where ${MONEY_SETTLED})::int`,
    })
    .from(paidBy)
    .innerJoin(contributions, eq(contributions.id, paidBy.contributionId))
    .groupBy(paidBy.eventId);
  // A ticket WordPress sold has no seat (the payments import brings the money,
  // never the place), so it is found by the event it names, as the Money rail
  // finds it (services/event-money.ts). Imported rows only: Harbour's own carry
  // `eventId` too and are counted through their seats above.
  const imported = await db
    .select({
      eventId: events.id,
      gross: sql<number>`coalesce(sum(${contributions.amountPennies}) filter (where ${MONEY_SETTLED}), 0)::int`,
      refunded: sql<number>`coalesce(sum(coalesce(${contributions.refundAmountPennies}, 0)) filter (where ${MONEY_SETTLED}), 0)::int`,
      payments: sql<number>`count(*) filter (where ${MONEY_SETTLED})::int`,
    })
    .from(contributions)
    .innerJoin(events, sql`${contributions.metadata}->>'eventId' = ${events.id}::text`)
    .where(and(inRange, eq(contributions.type, "event_ticket"), sql`${contributions.metadata}->>'wpItemId' is not null`, sql`not ${lineHasSeat}`))
    .groupBy(events.id);
  // A recording bought (services/event-recording-sales.ts) holds no seat either:
  // its money is found through its own table, one row per payment, so the report
  // and the event's Money rail (services/event-money.ts) state one figure.
  const recordings = await db
    .select({
      eventId: eventRecordingTickets.eventId,
      gross: sql<number>`coalesce(sum(${contributions.amountPennies}) filter (where ${MONEY_SETTLED}), 0)::int`,
      refunded: sql<number>`coalesce(sum(coalesce(${contributions.refundAmountPennies}, 0)) filter (where ${MONEY_SETTLED}), 0)::int`,
      payments: sql<number>`count(*) filter (where ${MONEY_SETTLED})::int`,
    })
    .from(eventRecordingTickets)
    .innerJoin(events, eq(events.id, eventRecordingTickets.eventId))
    .innerJoin(contributions, eq(contributions.id, eventRecordingTickets.contributionId))
    .where(inRange)
    .groupBy(eventRecordingTickets.eventId);
  const moneyOf = new Map(money.map((m) => [m.eventId, { ...m }]));
  for (const m of [...imported, ...recordings]) {
    const had = moneyOf.get(m.eventId);
    moneyOf.set(m.eventId, { eventId: m.eventId, gross: (had?.gross ?? 0) + m.gross, refunded: (had?.refunded ?? 0) + m.refunded, payments: (had?.payments ?? 0) + m.payments });
  }
  const rows = withWpPlaces(
    counts.map((r) => ({ ...r, gross: moneyOf.get(r.id)?.gross ?? 0, refunded: moneyOf.get(r.id)?.refunded ?? 0, payments: moneyOf.get(r.id)?.payments ?? 0 })),
    await wpPlacesByEvent(counts.map((r) => r.id)),
  );

  const totalTickets = rows.reduce((a, r) => a + r.tickets, 0);
  const totalAttended = rows.reduce((a, r) => a + r.attended, 0);
  const net = rows.reduce((a, r) => a + (r.gross - r.refunded), 0);
  // 🛑 TURNOUT IS OF EVENTS THAT HAVE HAPPENED. A place at an event still to
  // come has had no chance to be attended, so counting it would sink the rate
  // for every period that runs past today.
  const held = rows.filter((r) => r.over);
  const heldTickets = held.reduce((a, r) => a + r.tickets, 0);
  const heldAttended = held.reduce((a, r) => a + r.attended, 0);
  const comingTickets = totalTickets - heldTickets;
  const turnout =
    heldTickets > 0
      ? `${Math.round((heldAttended / heldTickets) * 100)}% turnout${comingTickets > 0 ? " at events held" : ""}`
      : totalTickets > 0
        ? "No events held yet"
        : "No tickets yet";

  // Tickets and attendance per event, oldest first, so the period reads left
  // to right. Each column is named by its date; the tooltip gives the title.
  const inOrder = [...rows].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  const eventsChart: ReportTable["chart"] = inOrder.length > 0
    ? {
        title: "Tickets and attendance by event",
        labels: inOrder.map((r) => shortDate(r.startsAt)),
        titles: inOrder.map((r) => r.title),
        series: [
          { key: "tickets", label: "Tickets", values: inOrder.map((r) => r.tickets) },
          { key: "attended", label: "Attended", values: inOrder.map((r) => r.attended) },
        ],
        kind: "number",
      }
    : undefined;

  return {
    key: "events",
    title: REPORTS.events.title,
    period,
    ...(eventsChart ? { chart: eventsChart } : {}),
    stats: [
      { label: "Events", value: rows.length, kind: "number", hint: "Starting in the range" },
      { label: "Tickets", value: totalTickets, kind: "number", hint: "Excluding cancellations" },
      { label: "Attended", value: totalAttended, kind: "number", hint: turnout },
      // "Ticket income", because it is: a gift made with a booking is a
      // donation to the general fund, not ticket income. The event record's
      // Money rail shows it beside the tickets, so a bare "Net" here would read
      // as the same figure and disagree with it.
      { label: "Ticket income", value: net, kind: "money", hint: "After refunds" },
    ],
    columns: [
      { key: "event", label: "Event", kind: "text" },
      { key: "date", label: "Date", kind: "text" },
      { key: "tickets", label: "Tickets", kind: "number" },
      { key: "attended", label: "Attended", kind: "number" },
      { key: "net", label: "Ticket income", kind: "money" },
    ],
    rows: rows.map((r) => ({
      cells: [r.title, shortDate(r.startsAt), r.tickets, r.attended, r.gross - r.refunded],
      payments: r.payments,
      drill: { to: "event" as const, params: { id: r.id } },
    })),
    totals: ["Total", "", totalTickets, totalAttended, net],
    notes: [
      MONEY_RULE,
      "Cancelled tickets are excluded from the ticket and attendance counts, as they hold no seat. Their money follows the refund: once refunded it nets out, but a cancellation whose refund failed still counts, because the Society still holds that money.",
      "A gift made with a booking is a donation, not ticket income, so it is not counted here. A recording sold counts as income, but not as a ticket.",
      "Attendance is only as good as the register: it defaults on once an event passes, and staff correct it.",
    ],
  };
}

/**
 * The places WordPress sold (services/wp-event-places.ts), added to the
 * Events report's counts. They count as attended once the event is over, as an
 * untouched Harbour place does (`ticketAttended`): no register was kept for them.
 */
export function withWpPlaces<R extends { id: string; tickets: number; attended: number; over: boolean }>(rows: R[], wp: Map<string, number>): R[] {
  return rows.map((r) => {
    const n = wp.get(r.id) ?? 0;
    return n ? { ...r, tickets: r.tickets + n, attended: r.attended + (r.over ? n : 0) } : r;
  });
}

// ── Conference tickets ───────────────────────────────────────────────────────

/**
 * Tickets sold for each conference, year on year: members, non-members and
 * concessions. The Conference organiser's Reports tab and
 * the Events admin's too. COUNTS ONLY: no column names a person, and the only
 * drill is to the conference itself.
 *
 * A place is one `event_tickets` row, as everywhere else in Events. Three rules:
 *
 * 1. 🛑 CANCELLED PLACES ARE LEFT OUT, as the Events report leaves them out:
 *    they hold no seat. A refund made on its own (from Payments) cancels
 *    nothing, so that place still counts, as it still holds its seat.
 *
 * 2. 🛑 MEMBER MEANS A MEMBER WHEN THEY BOOKED, not a member today. The
 *    attendee list asks "a current member" (services/event-attendees.ts), which
 *    is right for a door list and wrong for a comparison across years: everyone
 *    who has lapsed since 2025 would move the 2025 conference's members into its
 *    non-members, and the year-on-year line would fall for no reason. So it asks
 *    `membership_periods` at the ticket's `created_at` (`memberAtInstant`), as
 *    `coversInstant` (lib/membership-history.ts) and the headcount rule do. Every
 *    seat in a booking carries the booker's `member_id`, so a member's guests
 *    count as the booker does: they were sold at the member's rate.
 *
 * 3. 🛑 A CONCESSION IS THE EVENT'S OWN TIER SAYING SO, the tier the ticket
 *    counts under by `ticketTypeOf()` (services/event-ticket-type.ts) as the
 *    attendee list resolves it, never the label read for "student". It is a
 *    matter of means, not membership, so concessions are
 *    counted WITHIN members and non-members rather than as a third share: the
 *    same split the attendee list's chips make. A student members' rate is a
 *    concession too (lib/ticket-audience.ts `isReducedRate`), so the count
 *    does not fall when a conference moves its student rate to one. A tier renamed after it sold
 *    keeps its places; one removed leaves them with no tier, so they are not
 *    concessions, and the attendee list reads them the same way.
 *
 * Every conference, newest first, cancelled or not: a conference called off is
 * a row of zeros, which is what happened that year.
 */
async function conferenceTicketsReport(): Promise<ReportTable> {
  const conferences = await db
    .select({ id: events.id, title: events.title, startsAt: events.startsAt })
    .from(events)
    .where(eq(events.category, CONFERENCE_CATEGORY))
    .orderBy(desc(events.startsAt));

  // Column against column throughout, so no Date is interpolated into a
  // template (the ERR_INVALID_ARG_TYPE trap noted in membershipOverTime).
  const places = await db
    .select({
      eventId: eventTickets.eventId,
      member: memberAtInstant(eventTickets.memberId, eventTickets.createdAt),
      concession: sql<boolean>`exists (
        select 1 from ${eventTicketTypes}
        where ${eventTicketTypes.id} = ${ticketTypeOf()}
          and (${eventTicketTypes.concession} or ${eventTicketTypes.studentMembersOnly})
      )`,
    })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .where(and(eq(events.category, CONFERENCE_CATEGORY), isNull(eventTickets.cancelledAt)));

  const counts = new Map<string, { tickets: number; members: number; concessions: number }>();
  for (const p of places) {
    const c = counts.get(p.eventId) ?? { tickets: 0, members: 0, concessions: 0 };
    c.tickets += 1;
    if (p.member) c.members += 1;
    if (p.concession) c.concessions += 1;
    counts.set(p.eventId, c);
  }
  // Places WordPress sold: tickets, and members by the payer at the time. The
  // import does not say which tier a line was, so none is a concession.
  for (const p of await wpPlaceLines(conferences.map((ev) => ev.id))) {
    const c = counts.get(p.eventId) ?? { tickets: 0, members: 0, concessions: 0 };
    c.tickets += p.places;
    if (p.member) c.members += p.places;
    counts.set(p.eventId, c);
  }
  const rows = conferences.map((ev) => ({ ...ev, ...(counts.get(ev.id) ?? { tickets: 0, members: 0, concessions: 0 }) }));

  // Year on year, oldest first: members and non-members stacked, so the
  // column is the conference's tickets. Concessions cut across both, so they
  // stay a column of the table rather than a third segment.
  // A conference not yet on sale is left off: a column at nought reads as a
  // year that sold nothing.
  const byYear = [...rows].reverse().filter((r) => r.tickets > 0);
  const conferenceChart: ReportTable["chart"] = byYear.length > 0
    ? {
        title: "Tickets by conference",
        labels: byYear.map((r) => londonDayKey(r.startsAt).slice(0, 4)),
        titles: byYear.map((r) => r.title),
        series: [
          { key: "members", label: "Members", values: byYear.map((r) => r.members) },
          { key: "nonMembers", label: "Non-members", values: byYear.map((r) => r.tickets - r.members) },
        ],
        stacked: true,
        kind: "number",
      }
    : undefined;

  return {
    key: "conference-tickets",
    title: REPORTS["conference-tickets"].title,
    ...(conferenceChart ? { chart: conferenceChart } : {}),
    // The newest three, one tile each, labelled by year: the comparison the
    // report exists for, on the index card before anyone opens it.
    stats: rows.slice(0, 3).map((r) => ({ label: londonDayKey(r.startsAt).slice(0, 4), value: r.tickets, kind: "number" as const, hint: r.title })),
    columns: [
      { key: "conference", label: "Conference", kind: "text" },
      { key: "date", label: "Date", kind: "text" },
      { key: "tickets", label: "Tickets", kind: "number" },
      { key: "members", label: "Members", kind: "number" },
      { key: "nonMembers", label: "Non-members", kind: "number" },
      { key: "concessions", label: "Concessions", kind: "number" },
    ],
    rows: rows.map((r) => ({
      cells: [r.title, shortDate(r.startsAt), r.tickets, r.members, r.tickets - r.members, r.concessions],
      drill: { to: "event" as const, params: { id: r.id } },
    })),
    // No notes: the column headings carry it. The counting
    // rules are in docs/reports.md, under this report's entry.
  };
}

// ── Email campaigns ──────────────────────────────────────────────────────────

/**
 * How each campaign landed. Per-campaign figures are on the campaign page; this
 * is the view ACROSS campaigns — "are clicks going up or down" can't be
 * answered by opening twenty pages one at a time.
 *
 * `email_recipients.status` is a lifecycle, not a set of counters: a recipient who
 * clicked has status `clicked` and nothing else. So a figure built from this table
 * counts everyone who reached a status or went beyond it.
 */
async function emailCampaignsReport(period: Period): Promise<ReportTable> {
  const reached = (...statuses: string[]) => sql<number>`count(*) filter (where ${emailRecipients.status} in (${sql.join(statuses.map((x) => sql`${x}`), sql`, `)}))::int`;
  const { start, endExclusive } = bounds(period);

  const rows = await db
    .select({
      id: emailCampaigns.id,
      subject: emailCampaigns.subject,
      sentAt: emailCampaigns.sentAt,
      recipients: sql<number>`count(${emailRecipients.id})::int`,
      // Sent-or-beyond, per the lifecycle note above.
      sentTo: reached("sent", "delivered", "clicked", "bounced", "complained"),
      clicked: reached("clicked"),
      bounced: reached("bounced", "complained"),
      // NO `suppressed` here. The enum has the value but nothing ever writes it:
      // sendCampaign creates rows only for the people it resolved (suppression is
      // applied BEFORE the insert) and records the rest as the scalar
      // emailCampaigns.suppressedCount. A `filter (where status = 'suppressed')`
      // is therefore always 0, and selecting it invited someone to surface a
      // permanent zero as if it meant something.
    })
    .from(emailCampaigns)
    .leftJoin(emailRecipients, eq(emailRecipients.campaignId, emailCampaigns.id))
    .where(
      and(
        isNotNull(emailCampaigns.sentAt),
        gte(emailCampaigns.sentAt, start),
        lt(emailCampaigns.sentAt, endExclusive),
      ),
    )
    .groupBy(emailCampaigns.id, emailCampaigns.subject, emailCampaigns.sentAt)
    .orderBy(desc(emailCampaigns.sentAt));

  const total = (k: "recipients" | "sentTo" | "clicked" | "bounced") => rows.reduce((a, r) => a + r[k], 0);
  const sent = total("sentTo");
  // Percentages are over people actually SENT to, not every recipient row
  // (failed and still-queued rows are not).
  const pct = (n: number) => (sent > 0 ? `${Math.round((n / sent) * 100)}% of those sent to` : "Nothing sent yet");

  const notes = ["Opens are not counted."];

  return {
    key: "email-campaigns",
    title: REPORTS["email-campaigns"].title,
    period,
    stats: [
      { label: "Campaigns", value: rows.length, kind: "number", hint: "Sent in the range" },
      // NOT "including suppressed", which is the
      // opposite of what it counts: a suppressed person never gets a recipient
      // row, so this figure is precisely the people each campaign was queued to.
      { label: "Recipients", value: total("recipients"), kind: "number", hint: "People the campaigns were sent to" },
      { label: "Clicked", value: total("clicked"), kind: "number", hint: pct(total("clicked")) },
    ],
    columns: [
      { key: "subject", label: "Campaign", kind: "text" },
      { key: "sent", label: "Sent", kind: "text" },
      { key: "recipients", label: "Recipients", kind: "number" },
      { key: "clicked", label: "Clicked", kind: "number" },
      { key: "bounced", label: "Bounced", kind: "number" },
    ],
    rows: rows.map((r) => ({
      cells: [r.subject, r.sentAt ? shortDate(r.sentAt) : "—", r.recipients, r.clicked, r.bounced],
      drill: { to: "campaign" as const, params: { id: r.id } },
    })),
    // The Recipients total must total the RECIPIENTS COLUMN, not `sent` (rows
    // that reached SES or beyond), a different population: the moment any
    // recipient is still queued or has failed, the column would not add up to
    // its own total.
    totals: ["Total", "", total("recipients"), total("clicked"), total("bounced")],
    notes,
  };
}

// ── Gift Aid ─────────────────────────────────────────────────────────────────

/**
 * What the Society could reclaim, and what it actually has.
 *
 * DECLARED IS NOT CLAIMED. The two numbers are one word apart and can be
 * thousands of pounds apart, so they are separate rows here and are never added
 * together — the same rule the donation forms and the member record follow.
 *
 * A thin wrapper over giftAidTotals(): the arithmetic stays in
 * services/gift-aid.ts so this report and the member record cannot disagree
 * about what a declaration is worth.
 */
async function giftAidReport(actor: Actor): Promise<ReportTable> {
  const t = await giftAidTotals(actor);

  // No HMRC reference means the Society is not set up to claim at all, and a
  // page of zeroes would read as "nobody has declared" rather than "we don't do
  // this". Say which.
  const notes = t.reference
    ? [
        "Declared is not claimed. A declaration is the donor's statement about their own tax position; a claim is what the Society files with HMRC.",
        "Only settled donations count: a pending or failed payment has no gift to reclaim on.",
        "Reclaim is 25p per £1, rounded down. Over-claiming is the error that matters.",
      ]
    : [
        "The Society has no HMRC Gift Aid reference set, so no donation form asks for a declaration and there is nothing to claim. Set one in Settings → Society to switch it on.",
      ];

  return {
    key: "gift-aid",
    title: REPORTS["gift-aid"].title,
    stats: [
      { label: "Declarations", value: t.declaredCount, kind: "number", hint: "On settled donations" },
      { label: "Donors", value: t.donorCount, kind: "number" },
      { label: "Declared", value: t.declaredPennies, kind: "money", hint: "The gifts themselves" },
      { label: "Reclaimable", value: t.reclaimablePennies, kind: "money", hint: "25p per £1, rounded down" },
      { label: "Not yet claimed", value: t.unclaimedReclaimPennies, kind: "money", hint: t.claimedCount > 0 ? "Reclaim on gifts in no filed claim" : "Nothing has been filed" },
    ],
    columns: [
      { key: "state", label: "", kind: "text" },
      { key: "gifts", label: "Gifts", kind: "number" },
      { key: "value", label: "Value of gifts", kind: "money" },
      { key: "reclaim", label: "Reclaim at 25%", kind: "money" },
    ],
    // Filed is what the claims carried; the other two are net of refunds made
    // since. So Filed and Still to claim need not add up to Declared, and the
    // table never says they do.
    rows: [
      { cells: ["Declared", t.declaredCount, t.declaredPennies, t.reclaimablePennies] },
      { cells: ["Filed with HMRC", t.claimedCount, t.claimedPennies, t.claimedReclaimPennies] },
      { cells: ["Still to claim", t.unclaimedCount, t.unclaimedPennies, t.unclaimedReclaimPennies] },
    ],
    notes,
  };
}

// ── Donations by place ───────────────────────────────────────────────────────

/** A donor nothing places: no member record with a country, and no Gift Aid
 *  declaration postcode. */
const UNKNOWN_PLACE = "Unknown";

type PlaceMoney = { gifts: number; donated: number; aided: number };

/**
 * Donations over the period, and the Gift Aid on them, by where the donor is.
 *
 * The place is the donor's member record (the gift's member, or the
 * declaration's), read exactly as Members by country reads it: placed
 * country, nation and region. A guest donor with a Gift Aid declaration is
 * placed by the declaration's postcode, through the postcode answers Harbour
 * already holds (`geocode_cache`), and in the United Kingdom without a region
 * when it holds none: the declaration is a UK taxpayer's. Anyone else is
 * "Unknown".
 *
 * Settled gifts only, net of refunds, so a row is what the Society kept.
 * "Gift Aided" is the net value of the gifts that carry a declaration, and
 * reclaim is 25p per £1 on that, rounded down, as the Gift Aid report works
 * it. Counts and sums only: no row names a donor.
 */
async function donationsByPlace(period: Period): Promise<ReportTable> {
  const { start, endExclusive } = bounds(period);
  const net = sql<number>`greatest(${contributions.amountPennies} - coalesce(${contributions.refundAmountPennies}, 0), 0)`;
  const declaredPostcode = sql`nullif(trim(${giftAidDeclarations.declarantPostcode}), '')`;
  // The cache key, as cacheKey() in services/geocode.ts normalises it.
  const postcodeKey = sql`lower(regexp_replace(trim(${giftAidDeclarations.declarantPostcode}), '\\s+', ' ', 'g'))`;
  const hasMember = sql`${members.id} is not null`;
  const rows = await db
    .select({
      country: sql<string>`case when ${hasMember} then coalesce(${effectiveCountrySql}, ${UNKNOWN_PLACE}) when ${declaredPostcode} is not null then coalesce(${geocodeCache.country}, ${UK_CANONICAL}) else ${UNKNOWN_PLACE} end`,
      nation: sql<string | null>`case when ${hasMember} then nullif(trim(${members.placedNation}), '') else ${geocodeCache.nation} end`,
      region: sql<string | null>`case when ${hasMember} then nullif(trim(${members.placedRegion}), '') else ${geocodeCache.region} end`,
      // A guest's postcode Harbour has no answer for still names its nation
      // by its letters, as the seed's does (`ukNationFromPostcode`).
      guestPostcode: sql<string | null>`case when not ${hasMember} and ${geocodeCache.query} is null then ${declaredPostcode} end`,
      gifts: sql<number>`count(*)::int`,
      donated: sql<number>`coalesce(sum(${net}), 0)::int`,
      aided: sql<number>`coalesce(sum(${net}) filter (where ${giftAidDeclarations.id} is not null), 0)::int`,
    })
    .from(contributions)
    .leftJoin(giftAidDeclarations, eq(giftAidDeclarations.contributionId, contributions.id))
    .leftJoin(members, sql`${members.id} = coalesce(${contributions.memberId}, ${giftAidDeclarations.memberId})`)
    .leftJoin(geocodeCache, and(eq(geocodeCache.provider, POSTCODES_IO), sql`${geocodeCache.query} = ${postcodeKey}`))
    .where(and(eq(contributions.type, "donation"), MONEY_SETTLED, gte(contributions.createdAt, start), lt(contributions.createdAt, endExclusive)))
    .groupBy(sql`1`, sql`2`, sql`3`, sql`4`);

  const add = (a: PlaceMoney, b: PlaceMoney): PlaceMoney => ({ gifts: a.gifts + b.gifts, donated: a.donated + b.donated, aided: a.aided + b.aided });
  const zero: PlaceMoney = { gifts: 0, donated: 0, aided: 0 };
  const tallies: PlaceTally<PlaceMoney>[] = rows.map((r) => ({ country: r.country, nation: r.nation ?? (r.guestPostcode ? ukNationFromPostcode(r.guestPostcode) : null), region: r.region, value: { gifts: r.gifts, donated: r.donated, aided: r.aided } }));
  const byCountry = new Map<string, PlaceMoney>();
  for (const t of tallies) byCountry.set(t.country, add(byCountry.get(t.country) ?? zero, t.value));
  // Largest first, with Unknown last whatever its size: it is not a place.
  const countries = [...byCountry.entries()].sort(
    (a, b) => Number(a[0] === UNKNOWN_PLACE) - Number(b[0] === UNKNOWN_PLACE) || b[1].donated - a[1].donated || a[0].localeCompare(b[0]),
  );
  const total = countries.reduce((acc, [, v]) => add(acc, v), zero);
  const cells = (country: string, label: string, v: PlaceMoney) => [country, label, v.gifts, v.donated, v.aided, giftAidPennies(v.aided)];
  const top = countries.find(([c]) => c !== UNKNOWN_PLACE);

  return {
    key: "donations-by-place",
    title: REPORTS["donations-by-place"].title,
    map: { value: "donated" },
    period,
    groupFirstColumn: true,
    stackOnPhone: true,
    stats: [
      { label: "Donated", value: total.donated, kind: "money", hint: "After refunds, over the period" },
      { label: "Gift Aided", value: total.aided, kind: "money", hint: "Gifts with a declaration" },
      { label: "Largest place", value: top?.[1].donated ?? 0, kind: "money", hint: top ? top[0] : "No donations yet" },
      { label: "Place unknown", value: byCountry.get(UNKNOWN_PLACE)?.donated ?? 0, kind: "money", hint: `of ${total.gifts} gifts` },
    ],
    columns: [
      { key: "country", label: "Country", kind: "text" },
      { key: "region", label: "Region", kind: "text" },
      { key: "gifts", label: "Gifts", kind: "number" },
      { key: "donated", label: "Donated", kind: "money" },
      { key: "aided", label: "Gift Aided", kind: "money" },
      { key: "reclaim", label: "Reclaim at 25%", kind: "money" },
    ],
    rows: countries.flatMap(([country, v]): ReportRow[] => [
      { cells: cells(country, "", v) },
      ...placeBreakdown(country, tallies, add, (m) => m.donated).map((sub): ReportRow => ({ cells: cells(country, sub.label, sub.value), subrow: true })),
    ]),
    totals: cells("Total", "", total),
    notes: [
      "Settled donations only, after refunds. Place is the donor's member record, or their Gift Aid declaration's postcode when they have none; 'Unknown' means neither.",
      "Reclaim is 25p per £1 of Gift Aided gifts, rounded down. Declared is not claimed: the Gift Aid report says what has been filed.",
    ],
  };
}

// ── CPD ──────────────────────────────────────────────────────────────────────

/**
 * Hours logged per member for the CPD year in progress, and who is short.
 *
 * Each submission's year is its round's (1 June – 31 May, or 1 October –
 * 30 September) and carries the ENDING year, so this is a snapshot of each
 * round's year in progress rather than a date range the user picks — a
 * half-finished year compared against a full-year minimum would otherwise read
 * as everyone failing.
 */
const regStatusLabel = (status: string): string => REG_STATUS_LABEL_STAFF[status] ?? status;

async function cpdReport(now: Date): Promise<ReportTable> {
  // Each round's year in progress, named by the year it ends in.
  const inProgress = Object.fromEntries(UKCP_ROUNDS.map((round) => [round, currentRegistrationYear(round, now)])) as Record<UkcpRound, number>;

  const hours = sql<number>`coalesce(sum(${cpdEntries.hours}), 0)::float`;
  const rows = await db
    .select({
      memberId: members.id,
      fullName: members.fullName,
      first: members.firstName,
      last: members.lastName,
      round: accreditationSubmissions.round,
      hours,
      entries: sql<number>`count(${cpdEntries.id})::int`,
      status: accreditationSubmissions.status,
    })
    .from(accreditationSubmissions)
    .innerJoin(members, eq(members.id, accreditationSubmissions.memberId))
    .leftJoin(cpdEntries, eq(cpdEntries.submissionId, accreditationSubmissions.id))
    .where(or(...UKCP_ROUNDS.map((round) => and(eq(accreditationSubmissions.round, round), eq(accreditationSubmissions.year, inProgress[round])))))
    .groupBy(members.id, members.fullName, members.firstName, members.lastName, accreditationSubmissions.round, accreditationSubmissions.status)
    .orderBy(desc(hours), asc(members.lastName), asc(members.firstName));

  const short = rows.filter((r) => r.hours < CPD_MIN_ANNUAL);
  // To one decimal place, as each row and the table's total show it, so the
  // card and the total agree.
  const totalHours = Math.round(rows.reduce((a, r) => a + r.hours, 0) * 10) / 10;
  const october = rows.filter((r) => r.round === "october").length;
  // Never "this year": with two rounds there are two, each named. Each date
  // keeps its day, month and year on one line ("1 Oct 2026", never "1" / "Oct").
  const whole = (date: string) => date.replace(/ /g, "\u00a0");
  const period = (round: UkcpRound) => periodLabel(inProgress[round], round).split(" – ").map(whole).join(" – ");
  const yearEnds = (round: UkcpRound) => whole(shortDayKey(roundYearDays(inProgress[round], round).last));

  return {
    key: "cpd",
    title: REPORTS.cpd.title,
    stats: [
      { label: "Members logging CPD", value: rows.length, kind: "number", hint: `${october.toLocaleString("en-GB")} in the October round` },
      { label: "Below the minimum", value: short.length, kind: "number", hint: `Fewer than ${CPD_MIN_ANNUAL} hours so far` },
      { label: "Hours logged", value: totalHours, kind: "number", hint: `Years to ${yearEnds("june")} and ${yearEnds("october")}` },
    ],
    // Submission, with the shortfall the office acts on, sits beside the hours,
    // ahead of Entries and the round: at phone width the table scrolls inside its
    // box, and the shortfall must be in view before it does.
    columns: [
      { key: "member", label: "Member", kind: "text" },
      { key: "hours", label: "Hours", kind: "number" },
      { key: "status", label: "Submission", kind: "text" },
      { key: "entries", label: "Entries", kind: "number" },
      { key: "round", label: "UKCP round", kind: "text" },
    ],
    rows: rows.map((r) => ({
      cells: [
        nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }),
        Math.round(r.hours * 10) / 10,
        // The shortfall is the thing the office acts on, so it's said on the row
        // rather than left to be worked out from the number beside it.
        r.hours < CPD_MIN_ANNUAL ? `${regStatusLabel(r.status)}, ${Math.round((CPD_MIN_ANNUAL - r.hours) * 10) / 10}h short` : regStatusLabel(r.status),
        r.entries,
        UKCP_ROUND_LABELS[r.round],
      ],
      drill: { to: "member" as const, params: { id: r.memberId } },
    })),
    totals: ["Total", totalHours, "", rows.reduce((a, r) => a + r.entries, 0), null],
    notes: [
      `Years in progress: ${period("june")} (June round), ${period("october")} (October round).`,
      `The annual minimum is ${CPD_MIN_ANNUAL} hours. A member part-way through the year being "short" is expected, not a problem; it's the ones still short near the end of their year that matter.`,
      `Only members with a submission for ${period("june")} or ${period("october")} appear. Someone who hasn't started one isn't logging CPD here at all.`,
    ],
  };
}

// ── UKCP register ────────────────────────────────────────────────────────────

/**
 * Every UKCP registrant, as the Registration Officer reconciles them against
 * the records UKCP sends each February (docs/ukcp-reaccreditation.md): UKCP
 * number, round, first registration, the five-year re-accreditation years
 * worked out from those two, and their latest renewal. Registrants with no date
 * come first, so the first February loads the register; then by surname. Each row
 * opens the member, where a difference is corrected.
 *
 * Filtered to the five-year re-accreditations approved in a round (`approvedIn`,
 * "june-2027"), it is the list the officer sends UKCP's Membership Team after
 * that round: those registrants alone, counted, the round named on the table.
 */
async function ukcpRegisterReport(now: Date, approvedIn: readonly string[], renewals = true): Promise<ReportTable> {
  const registered = and(eq(members.ukcpRegistered, true), isNull(members.deletedAt));
  // `renewals` false: the UKCP renewals switch hides renewals from the reader
  // (lib/ukcp-renewals.ts), so the register is the registration alone: no
  // latest renewal, its status or the five-year approvals filter, which are
  // all read off renewal submissions.
  const [registrants, latest, approvedFiveYears] = await Promise.all([
    db
      .select({
        memberId: members.id,
        fullName: members.fullName,
        first: members.firstName,
        last: members.lastName,
        ukcpNumber: members.ukcpNumber,
        firstRegistered: members.ukcpFirstRegistered,
        round: members.ukcpRound,
      })
      .from(members)
      .where(registered),
    // Each registrant's latest renewal: the year furthest on, whatever its status.
    !renewals ? [] : db
      .selectDistinctOn([accreditationSubmissions.memberId], { memberId: accreditationSubmissions.memberId, year: accreditationSubmissions.year, status: accreditationSubmissions.status })
      .from(accreditationSubmissions)
      .innerJoin(members, eq(members.id, accreditationSubmissions.memberId))
      .where(registered)
      .orderBy(accreditationSubmissions.memberId, desc(accreditationSubmissions.year)),
    // The five-year re-accreditations approved, each in its round.
    !renewals ? [] : db
      .select({ memberId: accreditationSubmissions.memberId, year: accreditationSubmissions.year, round: accreditationSubmissions.round })
      .from(accreditationSubmissions)
      .innerJoin(members, eq(members.id, accreditationSubmissions.memberId))
      .where(and(registered, eq(accreditationSubmissions.kind, "five_year"), eq(accreditationSubmissions.status, "approved"))),
  ]);
  const latestBy = new Map(latest.map((l) => [l.memberId, l]));

  // One option per round with an approved five-year in it, the latest first.
  const rounds = new Map<string, { round: UkcpRound; year: number; members: Set<string> }>();
  for (const a of approvedFiveYears) {
    const value = `${a.round}-${a.year}`;
    const r = rounds.get(value) ?? { round: a.round, year: a.year, members: new Set<string>() };
    r.members.add(a.memberId);
    rounds.set(value, r);
  }
  const roundOptions = [...rounds.entries()]
    .map(([value, r]) => ({ value, ...r, label: `${UKCP_ROUND_LABELS[r.round]} ${r.year} round`, deadline: roundDeadline(r.year, r.round) }))
    .sort((a, b) => b.deadline.localeCompare(a.deadline));
  const chosen = roundOptions.filter((o) => approvedIn.includes(o.value));
  const inChosen = (memberId: string) => chosen.some((o) => o.members.has(memberId));
  const today = londonDayKey(now);

  // Each round's year due next: the one whose deadline is the next to come.
  const due = Object.fromEntries(UKCP_ROUNDS.map((round) => [round, dueRoundYear(today, round)])) as Record<UkcpRound, number>;

  const rows = registrants
    .filter((r) => chosen.length === 0 || inChosen(r.memberId))
    .map((r) => ({
      ...r,
      name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }),
      years: r.firstRegistered ? fiveYearYearsAround(r.firstRegistered, r.round, due[r.round]) : null,
      renewal: latestBy.get(r.memberId) ?? null,
    }))
    // No date first, then by surname, as the other lists of people are.
    .sort((a, b) => Number(a.firstRegistered !== null) - Number(b.firstRegistered !== null) || `${a.last} ${a.first}`.localeCompare(`${b.last} ${b.first}`, "en-GB"));

  const unset = rows.filter((r) => r.firstRegistered === null).length;
  const october = rows.filter((r) => r.round === "october").length;
  // One figure per round anyone is in, named by its deadline, soonest first: a
  // five-year is due when the year due next is one of the registrant's.
  const dueStats: ReportStat[] = UKCP_ROUNDS.filter((round) => rows.some((r) => r.round === round))
    .map((round) => ({ round, deadline: roundDeadline(due[round], round) }))
    .sort((a, b) => a.deadline.localeCompare(b.deadline))
    .map(({ round, deadline }) => ({
      label: `Five-year due ${shortDayKey(deadline)}`,
      value: rows.filter((r) => r.round === round && r.years?.next === due[round]).length,
      kind: "number",
      hint: `${UKCP_ROUND_LABELS[round]} round`,
    }));
  const named = due.june;
  // "the June 2027 round", "the June 2027 and October 2026 rounds".
  const names = chosen.map((o) => `${UKCP_ROUND_LABELS[o.round]} ${o.year}`);
  const chosenRounds = names.length < 2 ? `the ${names[0] ?? ""} round` : `the ${names.slice(0, -1).join(", ")} and ${names.at(-1)} rounds`;

  return {
    key: "ukcp-register",
    title: REPORTS["ukcp-register"].title,
    asAt: today,
    // Filtered, the figures are the list's own: the register's would sit on a
    // printout for UKCP counting people it does not list.
    stats:
      chosen.length > 0
        ? [{ label: "Five-year approved", value: rows.length, kind: "number" }]
        : [
            { label: "Registrants", value: rows.length, kind: "number", hint: `${october.toLocaleString("en-GB")} in the October round` },
            { label: "First registered not set", value: unset, kind: "number" },
            ...dueStats,
          ],
    caption: chosen.length > 0 ? `Five-year re-accreditations approved in ${chosenRounds}` : undefined,
    matching: { count: rows.length, noun: ["person", "people"] },
    facets:
      roundOptions.length > 0
        ? [
            {
              key: "approved",
              label: "Five-year approved",
              options: roundOptions.map((o) => ({ value: o.value, label: o.label, count: o.members.size, selected: chosen.includes(o) })),
            },
          ]
        : undefined,
    columns: [
      { key: "member", label: "Member", kind: "text" },
      { key: "number", label: "UKCP number", kind: "text" },
      { key: "round", label: "UKCP round", kind: "text" },
      { key: "first", label: "First registered", kind: "text" },
      { key: "last", label: "Last five-year", kind: "text" },
      { key: "next", label: "Next five-year", kind: "text" },
      ...(renewals
        ? ([
            { key: "renewal", label: "Latest renewal", kind: "text" },
            { key: "status", label: "Status", kind: "text" },
          ] as const)
        : []),
    ],
    rows: rows.map((r) => ({
      cells: [
        r.name,
        r.ukcpNumber?.trim() || "—",
        UKCP_ROUND_LABELS[r.round],
        r.firstRegistered ? shortDayKey(r.firstRegistered) : "Not set",
        r.years?.last != null ? String(r.years.last) : "—",
        r.years ? String(r.years.next) : "—",
        ...(renewals ? [r.renewal ? String(r.renewal.year) : "—", r.renewal ? regStatusLabel(r.renewal.status) : "—"] : []),
      ],
      drill: { to: "member" as const, params: { id: r.memberId } },
    })),
    notes: [
      `The five-year re-accreditation falls in year 5 of a registration and every fifth year after it. Year 1 is the round year that starts nearest the first registration date. Anyone whose year 5 came before ${FIVE_YEAR_INTRODUCED} had their first five-year in ${FIVE_YEAR_INTRODUCED}.`,
      `A year is named by the year it ends in: ${named} is ${shortDayKey(`${named - 1}-06-01`)} to ${shortDayKey(`${named}-05-31`)} in the June round, and ${shortDayKey(`${named - 1}-10-01`)} to ${shortDayKey(`${named}-09-30`)} in the October round.`,
    ],
  };
}

// ── Directory ────────────────────────────────────────────────────────────────

/**
 * The note every directory report carries, so a figure read six months later
 * still knows what it counted. Written once — two reports over the same counters
 * that describe them differently is the drift docs/reports.md warns about.
 */
const DIRECTORY_NOTES = [
  `${ENQUIRY_RULE} Enquiries the relay accepted while email was switched off are excluded, as nobody received them.`,
  "Counted server-side, in Harbour's own tables. Bots, staff and a member looking at their own listing are excluded, and nothing records who looked.",
];

/** Score a listing with the SAME scorer the account page and the member record
 *  use — never a fourth idea of what "a full profile" means. */
const scoreOf = (r: ListingUsageRow): number => profileCompleteness(r.scorer).score;

/**
 * How each listing is doing — the office's half of the member-facing figures.
 *
 * Ranked by profile views, which makes one table answer both halves of the ask:
 * the top is the most-seen listings and the bottom is the least. A listing with
 * no activity at all is a row of zeros rather than a missing row, because
 * "nobody has ever opened this" is the finding.
 */
async function directoryListingsReport(period: Period): Promise<ReportTable> {
  const rows = await listingUsage(period);
  // Totals come from the counter tables directly, NOT from summing `rows` —
  // erased (anonymised) activity is in the totals and has no row.
  const totals = await listingTotals(period);
  const ranked = [...rows].sort(
    (a, b) => b.profileViews - a.profileViews || b.websiteClicks - a.websiteClicks || `${a.last} ${a.first}`.localeCompare(`${b.last} ${b.first}`),
  );
  const unseen = rows.filter((r) => r.profileViews === 0).length;

  return {
    key: "directory-listings",
    title: REPORTS["directory-listings"].title,
    period,
    stats: [
      { label: "Profile views", value: totals.profileViews, kind: "number", hint: `across ${rows.length} listings` },
      { label: "Website clicks", value: totals.websiteClicks, kind: "number" },
      { label: "Enquiries", value: totals.enquiries, kind: "number", hint: "Delivered by the relay" },
    ],
    columns: [
      { key: "member", label: "Member", kind: "text" },
      { key: "complete", label: "Complete %", kind: "number" },
      { key: "views", label: "Profile views", kind: "number" },
      { key: "clicks", label: "Website clicks", kind: "number" },
      { key: "enquiries", label: "Enquiries", kind: "number" },
    ],
    rows: ranked.map((r) => ({
      cells: [r.name, scoreOf(r), r.profileViews, r.websiteClicks, r.enquiries],
      // Opens the member record — the one place the office can act on what the
      // row says, by helping them finish the listing.
      drill: { to: "member" as const, params: { id: r.memberId } },
    })),
    totals: ["Total", null, totals.profileViews, totals.websiteClicks, totals.enquiries],
    notes: [
      ...DIRECTORY_NOTES,
      `Every opted-in listing, including ${unseen} nobody opened in this period.`,
      "Erased members' counts stay in the totals as an anonymous number and never appear as a row.",
    ],
  };
}

// ── Broken links on Find a therapist ─────────────────────────────────────────

/**
 * Listed members whose own website address fails the monthly check, and
 * whether they have been told.
 *
 * The check is services/website-check.ts: on the 2nd of each month it fetches
 * every listed member's addresses, keeps one row per address, and emails the
 * member once after two failed runs in a row. This is the office's list:
 * without it the result sits on each member's record and nowhere else, and
 * the membership secretary cannot see who has been written to, or whose dead
 * link is waiting a second month.
 *
 * 🛑 NOTHING IS FETCHED HERE, AND THE SAME RULES APPLY AS ON THE WEBSITE
 * REPORT. The rows are the check's own conclusions, put into the Broken links
 * vocabulary by `outcomeFromWebsiteCheck` so the two screens say the same word
 * about the same address. So a refusal (`blocked` — a firewall answering
 * 401/403/429) is a working site and is NOT a row, and a redirect that landed
 * was followed by the check and is `ok`. Only what actually fails is listed,
 * because every row here is somebody to write to.
 *
 * Section `people`, not `website`: the rows are members and the drill is the
 * record. The `website_editor`, who reaches no member record at any level,
 * sees these addresses without the people on the Broken links report instead.
 */
async function directoryBrokenLinksReport(now: Date): Promise<ReportTable> {
  const rows = await db
    .select({
      memberId: members.id,
      fullName: members.fullName,
      first: members.firstName,
      last: members.lastName,
      website: members.website,
      url: memberWebsiteChecks.url,
      outcome: memberWebsiteChecks.outcome,
      statusCode: memberWebsiteChecks.statusCode,
      lastCheckedAt: memberWebsiteChecks.lastCheckedAt,
      consecutiveFailures: memberWebsiteChecks.consecutiveFailures,
      notifiedAt: memberWebsiteChecks.notifiedAt,
    })
    .from(memberWebsiteChecks)
    .innerJoin(members, eq(members.id, memberWebsiteChecks.memberId))
    // LISTED members only — the predicate the check queues on and the public
    // directory filters on, imported rather than rewritten. A row left behind
    // by somebody who has since opted out is an address nobody can click.
    .where(listedInDirectory(now))
    // Longest-failing first: that is the order the secretary works in.
    .orderBy(desc(memberWebsiteChecks.consecutiveFailures), asc(members.lastName), asc(members.firstName), asc(memberWebsiteChecks.url));

  // An address the member has since replaced keeps its check row until the
  // next monthly run prunes it. Dropped here rather than listed, so nobody is
  // written to about a link they have already fixed.
  const current = rows.filter((r) => websiteList(r.website ?? "").includes(r.url));
  const classified = current.map((r) => ({ ...r, linkOutcome: outcomeFromWebsiteCheck({ outcome: r.outcome, statusCode: r.statusCode }) }));
  const failing = classified.filter((r) => isBroken(r.linkOutcome));
  const refused = classified.filter((r) => r.linkOutcome === "bot_protected").length;
  const emailed = failing.filter((r) => r.notifiedAt != null).length;

  const notes = [
    // The email is named as the admin sees it, read from the catalogue rather
    // than retyped, so a rename there cannot leave this pointing at nothing.
    `Listed members only, checked once a month. A member is emailed once, after the address has failed ${FAILURES_BEFORE_EMAIL} checks in a row: “${EDITABLE_EMAILS["website-unreachable"].name}”, under Emails → System emails.`,
  ];
  // Why a site the secretary knows is flaky is not here: the check declined to
  // count it, and a reader who cannot see that will go looking for it.
  if (refused > 0) notes.push(`${refused} address${refused === 1 ? "" : "es"} answered and refused the automated check. That is a working site behind a firewall, and it is not listed.`);

  return {
    key: "directory-broken-links",
    title: REPORTS["directory-broken-links"].title,
    stats: [
      { label: "Failing addresses", value: failing.length, kind: "number", hint: "On the last monthly check" },
      { label: "Members", value: new Set(failing.map((r) => r.memberId)).size, kind: "number", hint: "With a failing address" },
      { label: "Emailed", value: emailed, kind: "number", hint: `After ${FAILURES_BEFORE_EMAIL} failed checks in a row` },
    ],
    columns: [
      { key: "member", label: "Member", kind: "text" },
      { key: "website", label: "Website", kind: "text" },
      { key: "outcome", label: "Outcome", kind: "text" },
      { key: "checked", label: "Last checked", kind: "text" },
      { key: "failures", label: "Failed in a row", kind: "number" },
      { key: "emailed", label: "Emailed", kind: "text" },
    ],
    rows: failing.map((r) => ({
      cells: [
        nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }),
        r.url,
        // The Website report's word, with the status when there was one:
        // "Not found · 404" and "Unreachable" are different letters to write.
        r.statusCode != null ? `${linkOutcomeLabel(r.linkOutcome)} · ${r.statusCode}` : linkOutcomeLabel(r.linkOutcome),
        shortDate(r.lastCheckedAt),
        r.consecutiveFailures,
        r.notifiedAt ? shortDate(r.notifiedAt) : "",
      ],
      drill: { to: "member" as const, params: { id: r.memberId } },
    })),
    notes,
  };
}
