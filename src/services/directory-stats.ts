import { and, eq, gte, inArray, isNotNull, lt, lte, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { appSettings, directoryEnquiries, memberListingUsageDaily, members } from "../db/schema/index.js";
import { COUNTED_ENQUIRY_OUTCOMES, type OwnListingStats } from "../lib/directory-stats.js";
import { londonDayKey, londonDayRange } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { isBotUserAgent } from "./journal-stats.js";
import { type Actor } from "./authz.js";
import { consume } from "./rate-limit.js";
import { nameOf } from "../lib/member-name.js";

// Directory listing statistics — capture and read. See docs/directory-stats.md.
//
// Capture is aggregate-only: a qualifying view or click becomes ONE
// upsert increment on a per-day counter. No per-visit rows, no sessions, no
// addresses, no hashes. Nothing in here can answer "who looked at this listing",
// which is deliberate — the count is the product, the visitor is not.
//
// Every capture function is fire-and-forget (`void record…(…)`) and swallows its
// own errors. The app is a long-running Bun server, so an unawaited promise
// finishes off the request path: statistics can never slow a page down or break
// one. Same contract as services/journal-stats.ts, whose bot regex this reuses
// rather than growing a second one that would drift away from it.

/**
 * Count this hit?
 *
 * Three exclusions, and the third is specific to the directory: a member
 * checking their own listing must not inflate their own numbers. The account
 * page carries a "View public listing" link straight to it, so self-views would
 * otherwise be the commonest view a thinly-visited listing ever got — and the
 * figure the member is being shown would be mostly themselves.
 */
export function shouldCountListingUsage(actor: Actor, ua: string | null | undefined, subjectMemberId?: string): boolean {
  if (actor && actor.role !== "member") return false;
  if (subjectMemberId && actor?.id === subjectMemberId) return false;
  return !isBotUserAgent(ua);
}

/**
 * Today as a Postgres `date` — the LONDON day, the same boundary the reports
 * bound their periods with (`londonDayRange`, lib/format.ts).
 *
 * 🛑 THE COUNTER'S DAY AND THE REPORT'S DAY HAVE TO BE THE SAME DAY. The `day`
 * columns are compared as plain date keys (no timezone in the read at all), so
 * for these tables the boundary is decided HERE, on the write; the enquiry
 * counts beside them are timestamps and are bounded on the read. Move one
 * without the other and the two halves of one report disagree by an hour, in
 * opposite directions.
 *
 * Older rows are filed by UTC day; only 00:00–01:00 BST traffic differs.
 */
const todayLondon = (): string => londonDayKey(new Date());

// ── Capture ──────────────────────────────────────────────────────────────────

/** A `/find-a-therapist/<slug>` render — somebody opened this listing. */
export async function recordListingView(memberId: string, actor: Actor, ua: string | null | undefined): Promise<void> {
  if (!UUID_RE.test(memberId) || !shouldCountListingUsage(actor, ua, memberId)) return;
  try {
    await db
      .insert(memberListingUsageDaily)
      .values({ memberId, day: todayLondon(), profileViews: 1 })
      .onConflictDoUpdate({
        target: [memberListingUsageDaily.memberId, memberListingUsageDaily.day],
        set: { profileViews: sql`${memberListingUsageDaily.profileViews} + 1` },
      });
  } catch (err) {
    console.error("[directory-stats] view increment failed:", err);
  }
}

/** How many website clicks one visitor address may add to one listing a day.
 *  The beacon is public and its origin check only stops browsers, so without a
 *  cap a script could raise a member's figure as far as it liked. */
export const WEBSITE_CLICKS_PER_IP_DAILY = 5;

/** A click through to one of the member's own websites (same-origin beacon). */
export async function recordWebsiteClick(memberId: string, actor: Actor, ua: string | null | undefined, ip: string): Promise<void> {
  if (!UUID_RE.test(memberId) || !shouldCountListingUsage(actor, ua, memberId)) return;
  try {
    if (!(await consume(`directory-click:${ip}:${memberId}`, WEBSITE_CLICKS_PER_IP_DAILY, 24 * 60 * 60))) return;
    await db
      .insert(memberListingUsageDaily)
      .values({ memberId, day: todayLondon(), websiteClicks: 1 })
      .onConflictDoUpdate({
        target: [memberListingUsageDaily.memberId, memberListingUsageDaily.day],
        set: { websiteClicks: sql`${memberListingUsageDaily.websiteClicks} + 1` },
      });
  } catch (err) {
    console.error("[directory-stats] website click increment failed:", err);
  }
}

// ── Reads ────────────────────────────────────────────────────────────────────

/** How far back these counters are a real answer (`app_settings`, set by the
 *  migration that created the tables). Null on a database that predates it. */
export async function directoryStatsFrom(): Promise<Date | null> {
  const [row] = await db.select({ from: appSettings.directoryStatsFrom }).from(appSettings).limit(1);
  return row?.from ?? null;
}

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

/**
 * The signed-in member's own figures, over the last 12 months.
 *
 * `since` is the LATER of "twelve months ago" and "when we started counting", so
 * a member three weeks after go-live is told the window they are actually
 * looking at instead of a year's heading over three weeks of data. Same
 * reasoning as `membership_history_from`: a period we were not recording is
 * absent, not zero.
 */
export async function getOwnListingStats(actor: Actor): Promise<OwnListingStats | null> {
  if (!actor?.id) return null;
  const memberId = actor.id;
  const yearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
  const from = await directoryStatsFrom();
  const start = from && from > yearAgo ? from : yearAgo;
  const startDay = isoDay(start);

  const [usage] = await db
    .select({
      profileViews: sql<number>`coalesce(sum(${memberListingUsageDaily.profileViews}), 0)::int`,
      websiteClicks: sql<number>`coalesce(sum(${memberListingUsageDaily.websiteClicks}), 0)::int`,
    })
    .from(memberListingUsageDaily)
    .where(and(eq(memberListingUsageDaily.memberId, memberId), gte(memberListingUsageDaily.day, startDay)));

  // Enquiries come from `directory_enquiries`, NOT from a fourth column on the
  // usage table. One number, one home: a duplicate counter is exactly how two
  // screens start disagreeing about the same figure. `sent` only, per
  // ENQUIRY_RULE.
  const [enq] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(directoryEnquiries)
    .where(
      and(
        eq(directoryEnquiries.memberId, memberId),
        inArray(directoryEnquiries.outcome, [...COUNTED_ENQUIRY_OUTCOMES]),
        gte(directoryEnquiries.createdAt, start),
      ),
    );

  // A member who has published no website has nothing to click, so the figure is
  // absent rather than zero — "nobody clicked" and "there is no link to click"
  // are different answers and must not look the same.
  const [row] = await db.select({ website: members.website }).from(members).where(eq(members.id, memberId)).limit(1);
  const hasWebsite = Boolean(row?.website?.trim());

  return {
    profileViews: usage?.profileViews ?? 0,
    websiteClicks: hasWebsite ? (usage?.websiteClicks ?? 0) : null,
    enquiries: enq?.n ?? 0,
    since: startDay,
  };
}

// ── Report data (read by services/reports.ts) ─────────────────────────────────

/** The completeness scorer's inputs, carried on a usage row so the report can
 *  call the ONE `profileCompleteness()` the account page and the admin member
 *  record already use, rather than deriving "is this profile full" a third way. */
export type CompletenessSource = {
  hasPhoto: boolean;
  bio: string;
  accreditation: string;
  town: string;
  tradingName: string;
  website: string;
  languages: string;
  clientTypes: string[];
};

export type ListingUsageRow = {
  memberId: string;
  /** `nameOf` the record, title and all: the one to show. */
  name: string;
  first: string;
  last: string;
  slug: string | null;
  profileViews: number;
  websiteClicks: number;
  enquiries: number;
  scorer: CompletenessSource;
};

/**
 * Per-listing usage over the period, joined to the fields the completeness
 * scorer takes.
 *
 * 🛑 LEFT JOIN FROM `members`, not from the counters. A listing nobody has
 * opened has no counter rows at all, and the LEAST seen listings are half of
 * what the office asked for — starting from the usage table would drop them
 * silently and the report would quietly mean "listings with some activity".
 *
 * 🛑 An erased person's rows (member_id now null) never join here, so they can
 * never appear as a NAMED row. They still count — `listingTotals` reads the
 * counter tables directly, with no member join, which is what "counted, not
 * identified" buys.
 */
export async function listingUsage(period: { from: string; to: string }): Promise<ListingUsageRow[]> {
  const rows = await db
    .select({
      memberId: members.id,
      fullName: members.fullName,
      first: members.firstName,
      last: members.lastName,
      slug: members.slug,
      avatarPath: members.avatarPath,
      bio: members.bio,
      accreditation: members.accreditation,
      town: members.town,
      tradingName: members.tradingName,
      website: members.website,
      languages: members.languages,
      clientTypes: members.clientTypes,
      profileViews: sql<number>`coalesce(sum(${memberListingUsageDaily.profileViews}), 0)::int`,
      websiteClicks: sql<number>`coalesce(sum(${memberListingUsageDaily.websiteClicks}), 0)::int`,
    })
    .from(members)
    .leftJoin(
      memberListingUsageDaily,
      and(
        eq(memberListingUsageDaily.memberId, members.id),
        gte(memberListingUsageDaily.day, period.from),
        lte(memberListingUsageDaily.day, period.to),
      ),
    )
    .where(and(eq(members.directoryOptIn, true), isNotNull(members.slug)))
    .groupBy(
      members.id,
      members.fullName,
      members.firstName,
      members.lastName,
      members.slug,
      members.avatarPath,
      members.bio,
      members.accreditation,
      members.town,
      members.tradingName,
      members.website,
      members.languages,
      members.clientTypes,
    );

  const enquiryWindow = londonDayRange(period.from, period.to);
  const enquiries = await db
    .select({ memberId: directoryEnquiries.memberId, n: sql<number>`count(*)::int` })
    .from(directoryEnquiries)
    .where(
      and(
        isNotNull(directoryEnquiries.memberId),
        inArray(directoryEnquiries.outcome, [...COUNTED_ENQUIRY_OUTCOMES]),
        // LONDON days, end-exclusive, through the one helper — see
        // `londonDayRange` (lib/format.ts) for both halves of the rule.
        gte(directoryEnquiries.createdAt, enquiryWindow.start),
        lt(directoryEnquiries.createdAt, enquiryWindow.endExclusive),
      ),
    )
    .groupBy(directoryEnquiries.memberId);
  const enqByMember = new Map(enquiries.map((e) => [e.memberId as string, e.n]));

  return rows.map((r) => ({
    memberId: r.memberId,
    name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }),
    first: r.first,
    last: r.last,
    slug: r.slug,
    profileViews: r.profileViews,
    websiteClicks: r.websiteClicks,
    enquiries: enqByMember.get(r.memberId) ?? 0,
    scorer: {
      hasPhoto: r.avatarPath != null,
      bio: r.bio ?? "",
      accreditation: r.accreditation ?? "",
      town: r.town ?? "",
      tradingName: r.tradingName ?? "",
      website: r.website ?? "",
      languages: r.languages ?? "",
      clientTypes: r.clientTypes ?? [],
    },
  }));
}

/**
 * Society-wide totals for the period — the report's headline tiles.
 *
 * 🛑 Straight off the counter tables, with NO member join. The erase invariant
 * (stated on the retention migration, the schema, and printed as a note on the
 * report itself) is that anonymised rows — member_id set null by an erasure —
 * stay in these totals. Summing the per-member rows would drop them, and every
 * erasure would shrink the headline.
 */
export async function listingTotals(period: { from: string; to: string }): Promise<{ profileViews: number; websiteClicks: number; enquiries: number }> {
  const [usage] = await db
    .select({
      profileViews: sql<number>`coalesce(sum(${memberListingUsageDaily.profileViews}), 0)::int`,
      websiteClicks: sql<number>`coalesce(sum(${memberListingUsageDaily.websiteClicks}), 0)::int`,
    })
    .from(memberListingUsageDaily)
    .where(and(gte(memberListingUsageDaily.day, period.from), lte(memberListingUsageDaily.day, period.to)));
  const enquiryWindow = londonDayRange(period.from, period.to);
  const [enq] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(directoryEnquiries)
    .where(
      and(
        // No isNotNull(memberId) here — that filter is for ATTRIBUTING rows.
        inArray(directoryEnquiries.outcome, [...COUNTED_ENQUIRY_OUTCOMES]),
        gte(directoryEnquiries.createdAt, enquiryWindow.start),
        lt(directoryEnquiries.createdAt, enquiryWindow.endExclusive),
      ),
    );
  return { ...usage!, enquiries: enq!.n };
}
