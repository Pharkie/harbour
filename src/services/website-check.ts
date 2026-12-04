import { and, asc, eq, inArray, notInArray } from "drizzle-orm";

import { db } from "../db/client.js";
import { memberWebsiteChecks, members } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { websiteList } from "../lib/membertext.js";
import { MAX_CONCURRENT } from "../lib/link-check.js";
import { hostOf, MAX_PER_HOST, nextFailureCount, shouldNotify, websiteOutcome, type WebsiteOutcome } from "../lib/website-check.js";
import { listedInDirectory } from "./directory.js";
import { checkUrl, type FetchLike } from "./link-fetch.js";
import { sendSystemEmail } from "./system-emails.js";

/**
 * The monthly reachability check on listed members' website addresses.
 *
 * A member types their website once, at some point in the past decade, and
 * nothing has ever looked at it since. Save-time validation
 * (`invalidWebsites`) proves the address is well-FORMED; only fetching it
 * proves it still resolves. The Society's public directory is the thing this
 * protects: a dead link on a listing is a person who did not reach a therapist.
 *
 * Each address is asked by `checkUrl` (services/link-fetch.ts), the one link
 * checker, which the weekly broken-links report uses too: the same address gets
 * the same answer in both, and a Cloudflare challenge or a 5xx that clears on a
 * second try is never "broken". The rules for emailing live in
 * lib/website-check.ts; this file is the I/O around them.
 *
 * The CHECK is not gated on email being live — the results show on the admin
 * record and the member's own profile straight away — but the NOTICE only
 * stamps `notified_at` on a send that actually left, so while SES is dormant
 * nothing is silently marked as told.
 */

const BASE = baseUrl();

// ── The population ───────────────────────────────────────────────────────────

/** One address queued for checking, with the member it belongs to. */
export type QueuedSite = {
  memberId: string;
  email: string;
  firstName: string;
  url: string;
  /** The existing check row for this (member, url), when there is one. */
  previous: { consecutiveFailures: number; notifiedAt: Date | null } | null;
};

/**
 * Every address on a LISTED member's profile, least-recently-checked first.
 *
 * "Listed" is `listedInDirectory` from services/directory.ts — the same
 * predicate the public directory itself filters on, imported rather than
 * rewritten. Checking anyone else would be chasing a member about a link
 * nobody can see, and a fifth spelling of "is this person in the directory" is
 * exactly what that export exists to prevent.
 *
 * The ordering is what makes the per-host cap fair: an address skipped this
 * month because five of its housemates went first still has the oldest
 * `last_checked_at` next month, so it leads the queue rather than starving.
 */
export async function collectSitesToCheck(now: Date = new Date()): Promise<QueuedSite[]> {
  const rows = await db
    .select({
      memberId: members.id,
      email: members.email,
      firstName: members.firstName,
      website: members.website,
    })
    .from(members)
    .where(listedInDirectory(now));

  const withSites = rows.filter((r) => (r.website ?? "").trim() !== "");
  if (withSites.length === 0) return [];

  const existing = await db
    .select({
      memberId: memberWebsiteChecks.memberId,
      url: memberWebsiteChecks.url,
      lastCheckedAt: memberWebsiteChecks.lastCheckedAt,
      consecutiveFailures: memberWebsiteChecks.consecutiveFailures,
      notifiedAt: memberWebsiteChecks.notifiedAt,
    })
    .from(memberWebsiteChecks)
    .where(
      inArray(
        memberWebsiteChecks.memberId,
        withSites.map((r) => r.memberId),
      ),
    )
    .orderBy(asc(memberWebsiteChecks.lastCheckedAt));

  const key = (memberId: string, url: string) => `${memberId}\u0000${url}`;
  const prior = new Map(existing.map((e) => [key(e.memberId, e.url), e]));

  const queue: QueuedSite[] = [];
  for (const r of withSites) {
    for (const url of websiteList(r.website ?? "")) {
      const previous = prior.get(key(r.memberId, url)) ?? null;
      queue.push({
        memberId: r.memberId,
        email: r.email,
        firstName: r.firstName,
        url,
        previous: previous ? { consecutiveFailures: previous.consecutiveFailures, notifiedAt: previous.notifiedAt } : null,
      });
    }
  }

  // Never checked sorts first (no row = the oldest possible), then oldest check.
  const seenAt = (s: QueuedSite): number => {
    const row = prior.get(key(s.memberId, s.url));
    return row ? row.lastCheckedAt.getTime() : 0;
  };
  queue.sort((a, b) => seenAt(a) - seenAt(b));
  return queue;
}

/**
 * Forget check rows for addresses a member no longer lists. Without this, a
 * member who fixes a dead link by replacing it keeps the old row for ever, and
 * their profile goes on showing "not answering" beside an address that is not
 * there any more.
 */
async function pruneRemovedUrls(memberId: string, urls: string[]): Promise<void> {
  if (urls.length === 0) {
    await db.delete(memberWebsiteChecks).where(eq(memberWebsiteChecks.memberId, memberId));
    return;
  }
  await db.delete(memberWebsiteChecks).where(and(eq(memberWebsiteChecks.memberId, memberId), notInArray(memberWebsiteChecks.url, urls)));
}

// ── The run ──────────────────────────────────────────────────────────────────

export type LinkCheckReport = { checked: number; skipped: number; broken: number; notified: number };

/**
 * The monthly job.
 *
 * Order of business per address: fetch it, fold the outcome into the running
 * failure count, write the row, and — only for an address that has now failed
 * twice running and has not been reported — email the member once.
 *
 * 🛑 ONE EMAIL PER MEMBER PER RUN, not one per address. A member with three
 * dead links on the same expired domain has one problem, and three emails
 * about it would read as a malfunction. The notice names every address that
 * crossed the line together.
 */
export async function runWebsiteLinkCheck(opts: { now?: Date; fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void> } = {}): Promise<LinkCheckReport> {
  const now = opts.now ?? new Date();
  const queue = await collectSitesToCheck(now);

  // Prune before checking, so an address removed since last month is gone from
  // the record rather than merely un-refreshed.
  const urlsByMember = new Map<string, string[]>();
  for (const s of queue) urlsByMember.set(s.memberId, [...(urlsByMember.get(s.memberId) ?? []), s.url]);
  for (const [memberId, urls] of urlsByMember) await pruneRemovedUrls(memberId, urls);

  const perHost = new Map<string, number>();
  const report: LinkCheckReport = { checked: 0, skipped: 0, broken: 0, notified: 0 };
  /** Addresses that crossed the two-failure line in THIS run, by member. */
  const newlyBroken = new Map<string, { site: QueuedSite; urls: string[] }>();

  // A fixed pool of workers pulling from one cursor: `MAX_CONCURRENT` requests
  // in flight, no more, whatever the size of the register.
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const site = queue[cursor++];
      if (!site) return;

      const host = hostOf(site.url);
      const used = perHost.get(host) ?? 0;
      if (used >= MAX_PER_HOST) {
        // Skipped, NOT failed: leave the row exactly as it was, so a host we
        // declined to hammer never accumulates failures on a member's behalf.
        report.skipped += 1;
        continue;
      }
      perHost.set(host, used + 1);

      const result = await checkUrl(site.url, { fetchImpl: opts.fetchImpl, sleep: opts.sleep });
      const outcome = websiteOutcome(result.outcome);
      const { statusCode } = result;
      const consecutiveFailures = nextFailureCount(site.previous?.consecutiveFailures ?? 0, outcome);
      // Recovery clears the notice, so a site that breaks again later is
      // reported again rather than staying silently marked as told.
      const notifiedAt = outcome === "broken" ? (site.previous?.notifiedAt ?? null) : null;

      await db
        .insert(memberWebsiteChecks)
        .values({ memberId: site.memberId, url: site.url, lastCheckedAt: now, outcome, statusCode, consecutiveFailures, notifiedAt })
        .onConflictDoUpdate({
          target: [memberWebsiteChecks.memberId, memberWebsiteChecks.url],
          set: { lastCheckedAt: now, outcome, statusCode, consecutiveFailures, notifiedAt },
        });

      report.checked += 1;
      if (outcome === "broken") report.broken += 1;

      if (shouldNotify({ outcome, consecutiveFailures, notifiedAt })) {
        const entry = newlyBroken.get(site.memberId) ?? { site, urls: [] };
        entry.urls.push(site.url);
        newlyBroken.set(site.memberId, entry);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, Math.max(queue.length, 1)) }, worker));

  for (const { site, urls } of newlyBroken.values()) {
    if (await notifyMember(site, urls, now)) report.notified += 1;
  }
  return report;
}

/**
 * Tell one member, once, through the system-email chokepoint.
 *
 * `notified_at` is stamped only on a send SES accepted. While email is not
 * configured the send returns `not_configured` and nothing is stamped, so the
 * notice is still owed and goes out on the first run after the keys land,
 * rather than being marked delivered and never sent.
 */
export async function notifyMember(site: { memberId: string; email: string; firstName: string }, urls: string[], now: Date): Promise<boolean> {
  const { result } = await sendSystemEmail("website-unreachable", site.email, {
    vars: { first_name: site.firstName, website: urls.join("\n") },
    // Verified against src/pages/account/profile.astro — the page holding the
    // three website inputs. A wrong path here is a dead link in an email whose
    // entire subject is a dead link.
    ctaUrl: `${BASE}/account/profile`,
  });
  if (!result.ok) return false;
  await db
    .update(memberWebsiteChecks)
    .set({ notifiedAt: now })
    .where(and(eq(memberWebsiteChecks.memberId, site.memberId), inArray(memberWebsiteChecks.url, urls)));
  return true;
}

// ── Reading the results back ─────────────────────────────────────────────────

export type MemberWebsiteCheck = { url: string; outcome: WebsiteOutcome; lastCheckedAt: string };

/** The checks recorded for one member, for their record and their own profile.
 *  No authz — both callers have already gated (people:read / the signed-in
 *  member's own account). */
export async function websiteChecksFor(memberId: string): Promise<MemberWebsiteCheck[]> {
  const rows = await db
    .select({ url: memberWebsiteChecks.url, outcome: memberWebsiteChecks.outcome, lastCheckedAt: memberWebsiteChecks.lastCheckedAt })
    .from(memberWebsiteChecks)
    .where(eq(memberWebsiteChecks.memberId, memberId))
    .orderBy(asc(memberWebsiteChecks.url));
  return rows.map((r) => ({ url: r.url, outcome: r.outcome as WebsiteOutcome, lastCheckedAt: r.lastCheckedAt.toISOString() }));
}
