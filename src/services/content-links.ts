import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import {
  contentLinkOccurrences,
  contentLinks,
  emailCampaignTemplates,
  eventRecordings,
  events,
  journalArticles,
  memberWebsiteChecks,
  members,
  siteNavEntries,
  sitePageRedirects,
  sitePages,
  systemEmailOverrides,
  venues,
} from "../db/schema/index.js";
import { isRichDescription } from "../lib/event-description.js";
import { isSameSitePath } from "../lib/safe-redirect.js";
import {
  HOST_GAP_MS,
  isBroken,
  isLinkMark,
  isSilenced,
  MAX_CONCURRENT,
  needsAttention,
  outcomeFromWebsiteCheck,
  type LinkBlockReason,
  type LinkMark,
  type LinkOutcome,
  type LinkSource,
} from "../lib/link-check.js";
import { checkUrl, type FetchLike } from "./link-fetch.js";
import { dedupe, isResolvablePageKey, linksInHtml, linksInMixed, linksInText, normalisePath, normaliseUrl, pageIdFromKey, type ExtractedLink } from "../lib/link-extract.js";
import { roleCan } from "../lib/capabilities.js";
import { isCodeRoute, sharedSlugOf } from "../lib/site-routes.js";
import { pageMenuName } from "../lib/site-nav.js";
import type { SitePageContent } from "../lib/site-blocks.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { nameOf } from "../lib/member-name.js";

/**
 * The broken-link report: finding every link in the Society's editable content,
 * finding out what each one does, and remembering what the office concluded.
 *
 * Design and scope in docs/reports.md ("Broken links"); the rules are pure and
 * live in lib/link-check.ts and lib/link-extract.ts, which is why this file is
 * only the I/O around them.
 *
 * THREE PASSES, NOT ONE, and they are separable on purpose:
 *
 *   1. `collectLinks` reads every content table and extracts. Pure-ish, fast
 *      (a second), and touches no third party.
 *   2. `persistScan` writes what was found and forgets what has gone.
 *   3. `checkOutstanding` asks the internet, politely, over minutes.
 *
 * Splitting them is what makes the report honest while a check is running: the
 * occurrences are already correct, the outcomes are still yesterday's, and each
 * row says when it was last checked rather than implying it is live.
 */

// ── What the collector produces ──────────────────────────────────────────────

export type SourceLinks = {
  source: LinkSource;
  sourceId: string;
  sourceLabel: string;
  /** The admin screen that edits this thing, or null when nothing does. */
  sourcePath: string | null;
  links: ExtractedLink[];
};

// ── 1. Collecting ────────────────────────────────────────────────────────────

/**
 * Every link in every piece of editable content.
 *
 * 🛑 WHAT IS DELIBERATELY NOT HERE is as much of the design as what is, and it
 * is written down in docs/reports.md so nobody re-adds it as an oversight:
 * `site_page_versions` (history — a link in a superseded version cannot be
 * fixed), sent campaigns (same), galley FILES (see `collectArticles`),
 * `events.join_url` (a private meeting link that is meant to refuse strangers,
 * so checking it manufactures a permanent false positive), and stored file
 * keys (a missing upload is a storage-integrity question, not a link).
 */
export async function collectLinks(): Promise<SourceLinks[]> {
  const parts = await Promise.all([collectPages(), collectArticles(), collectEvents(), collectVenues(), collectRecordings(), collectSystemEmails(), collectCampaignTemplates(), collectNav()]);
  return parts.flat().filter((s) => s.links.length > 0);
}

/**
 * Content pages — BOTH the published body and the draft.
 *
 * Scanning only what is live would mean a broken link introduced in a draft is
 * invisible until the moment it goes public, which is the one moment nobody is
 * reading a report. Scanning only the draft would miss a live page nobody has
 * opened since. So both, deduped per (page, target, context) — the fetch cost
 * is nil either way, because a target is fetched once for the whole site
 * however many places name it.
 */
async function collectPages(): Promise<SourceLinks[]> {
  const rows = await db.select({ id: sitePages.id, slug: sitePages.slug, draft: sitePages.draft, published: sitePages.published }).from(sitePages);
  return rows.map((row) => {
    // 🛑 THE DRAFT IS SCANNED SECOND, AND ONLY FOR WHAT THE PUBLISHED COPY DOES
    // NOT ALREADY HAVE. Tagging the two passes "Published" and "Draft" listed
    // every ordinary link TWICE — a page's draft is a copy of what is live
    // almost all the time, so the commonest row in the report was a duplicate of
    // the row above it (caught by this feature's own integration test). A link
    // that is in both is one link; a link that is only in the draft is a
    // different fact and keeps its own label, because it is not public yet.
    const live = linksInContent(row.published, "Body");
    const seen = new Set(live.map((l) => `${l.kind} ${l.key} ${l.context}`));
    const draftOnly = linksInContent(row.draft, "Draft").filter((l) => !seen.has(`${l.kind} ${l.key} ${l.context.replace(/^Draft/, "Body")}`));
    return {
      source: "page" as const,
      sourceId: row.id,
      sourceLabel: row.published?.title || row.draft?.title || `/${row.slug}`,
      sourcePath: `/website/pages/${row.id}`,
      links: dedupe([...live, ...draftOnly]),
    };
  });
}

/** One page's content: its body, and the homepage's named texts. */
function linksInContent(content: SitePageContent | null, which: string): ExtractedLink[] {
  if (!content) return [];
  const out = linksInHtml(content.body, which);
  // The homepage's named texts are prose like any other and can hold an anchor.
  for (const [name, value] of Object.entries(content.fields ?? {})) out.push(...linksInHtml(value, `${which} · ${name}`));
  return out;
}

const classifyBlockUrl = (url: string): { kind: "external" | "path"; key: string } | null => {
  if (/^https?:\/\//i.test(url)) return { kind: "external", key: normaliseUrl(url) };
  if (isSameSitePath(url)) return { kind: "path", key: normalisePath(url) };
  return null;
};

/**
 * Journal articles: the full text, the abstract, and the licence.
 *
 * THE GALLEY FILES ARE NOT OPENED, and that is a scope line rather than an
 * omission. A galley is bytes in object storage — a PDF for most issues, HTML
 * for a few — produced by the publishing pipeline from the source the editors
 * hold. A dead link inside one cannot be fixed in Harbour: it is fixed in the
 * article source and the issue is rebuilt. Reporting it would be reporting
 * something the reader of this screen cannot act on, which is how a list stops
 * being read. `body_html` IS scanned, and for every HTML-galley article that is
 * the same text.
 *
 * The licence is a URL in a column (a Creative Commons deed, usually) and is
 * printed on the article page, so it breaks in public like any other link.
 */
async function collectArticles(): Promise<SourceLinks[]> {
  const rows = await db.select({ id: journalArticles.id, title: journalArticles.title, abstract: journalArticles.abstract, bodyHtml: journalArticles.bodyHtml, license: journalArticles.license }).from(journalArticles);
  return rows.map((row) => {
    const links = [...linksInHtml(row.bodyHtml ?? "", "Full text"), ...linksInHtml(row.abstract ?? "", "Abstract")];
    // An abstract may be plain text on an older import, in which case the
    // anchor scan finds nothing and a bare address would be missed.
    if (row.abstract && !/<a\b/i.test(row.abstract)) links.push(...linksInText(row.abstract, "Abstract"));
    if (row.license) links.push(...linksInText(row.license, "Licence"));
    return { source: "article" as const, sourceId: row.id, sourceLabel: row.title, sourcePath: `/journal/${row.id}`, links: dedupe(links) };
  });
}

/**
 * Events: the description, in whichever of its two formats, plus the captioned
 * links underneath it.
 *
 * `isRichDescription` is imported rather than re-derived — see `linksInMixed`
 * for what reading the 149 legacy rows as HTML would have cost.
 */
async function collectEvents(): Promise<SourceLinks[]> {
  const rows = await db.select({ id: events.id, title: events.title, description: events.description, links: events.links }).from(events);
  return rows.map((row) => {
    const found = linksInMixed(row.description, isRichDescription(row.description), "Description");
    for (const l of row.links ?? []) {
      const target = l.url ? classifyBlockUrl(l.url) : null;
      if (target) found.push({ ...target, context: "Links", excerpt: l.text ?? "" });
    }
    return { source: "event" as const, sourceId: row.id, sourceLabel: row.title, sourcePath: `/events/${row.id}`, links: dedupe(found) };
  });
}

async function collectVenues(): Promise<SourceLinks[]> {
  const rows = await db.select({ id: venues.id, name: venues.name, mapsUrl: venues.mapsUrl }).from(venues);
  return rows
    .filter((r) => r.mapsUrl)
    .map((row) => ({ source: "venue" as const, sourceId: row.id, sourceLabel: row.name, sourcePath: null, links: linksInText(row.mapsUrl ?? "", "Map") }));
}

/**
 * Event recordings.
 *
 * The row is named after the EVENT and its context is the recording's own
 * label, not the other way round. Named after the recording it would read
 * "Unedited camera feed · Recording · Recording": the kind twice, and the
 * event, the one fact you need in order to find it, not at all.
 */
async function collectRecordings(): Promise<SourceLinks[]> {
  const rows = await db
    .select({ id: eventRecordings.id, eventId: eventRecordings.eventId, label: eventRecordings.label, url: eventRecordings.url, eventTitle: events.title })
    .from(eventRecordings)
    .innerJoin(events, eq(events.id, eventRecordings.eventId));
  return rows.map((row) => ({
    source: "recording" as const,
    sourceId: row.id,
    sourceLabel: row.eventTitle,
    sourcePath: `/events/${row.eventId}`,
    links: linksInText(row.url, row.label),
  }));
}

/**
 * System emails — the OVERRIDES only, and only the copy fields.
 *
 * There should be no links in here at all: a system email's call-to-action URL
 * is code-controlled (`sendSystemEmail` takes `ctaUrl` from the caller), and the
 * office edits the label rather than the destination. So a `https://` in an
 * override body is an anomaly by definition — somebody has typed an address
 * into copy that is not rendered as a link and cannot be maintained. Finding
 * those is the point of including this source, not policing a link surface.
 *
 * The built-in defaults in lib/system-email-templates.ts are code and are not
 * scanned: a link in one is a code review's job, not the office's.
 */
async function collectSystemEmails(): Promise<SourceLinks[]> {
  const rows = await db.select({ key: systemEmailOverrides.key, subject: systemEmailOverrides.subject, heading: systemEmailOverrides.heading, body: systemEmailOverrides.body, footerNote: systemEmailOverrides.footerNote }).from(systemEmailOverrides);
  return rows.map((row) => ({
    source: "system_email" as const,
    sourceId: row.key,
    sourceLabel: row.key,
    sourcePath: "/emails/settings",
    links: dedupe([
      ...linksInText(row.subject ?? "", "Subject"),
      ...linksInText(row.heading ?? "", "Heading"),
      ...linksInText(row.body ?? "", "Body"),
      ...linksInText(row.footerNote ?? "", "Footer"),
    ]),
  }));
}

/**
 * Campaign TEMPLATES, not sent campaigns.
 *
 * A template is the thing somebody starts the next newsletter from, so a dead
 * button in one is a dead button in every future send. A campaign that has
 * already gone is history: the links in it are in several hundred inboxes and
 * changing the row would change nothing.
 */
async function collectCampaignTemplates(): Promise<SourceLinks[]> {
  const rows = await db.select({ id: emailCampaignTemplates.id, name: emailCampaignTemplates.name, blocks: emailCampaignTemplates.blocks }).from(emailCampaignTemplates);
  return rows.map((row) => {
    const found: ExtractedLink[] = [];
    for (const block of row.blocks ?? []) {
      if (block.type === "button") pushUrl(found, block.url, "Button", block.label ?? "");
      else if (block.type === "image") {
        pushUrl(found, block.url, "Image", block.alt ?? "");
        if (block.href) pushUrl(found, block.href, "Image link", block.alt ?? "");
      } else if (block.type === "imageText") pushUrl(found, block.url, "Image", block.alt ?? "");
      else if (block.type === "text" || block.type === "callout" || block.type === "heading") found.push(...linksInText(block.text ?? "", "Text"));
    }
    return { source: "campaign_template" as const, sourceId: row.id, sourceLabel: row.name, sourcePath: "/emails", links: dedupe(found) };
  });
}

function pushUrl(into: ExtractedLink[], url: string | undefined, context: string, excerpt: string): void {
  const target = url ? classifyBlockUrl(url) : null;
  if (target) into.push({ ...target, context, excerpt });
}

/**
 * The navigation tree — page entries only.
 *
 * 🛑 `kind: "route"` IS SKIPPED. Those
 * entries name a code route (`journal/issues`), and whether a code route exists
 * is settled at build time by `tests/unit/site-nav.test.ts`, which fails if one
 * stops being real. Re-checking them here would either duplicate that test or,
 * worse, fetch Harbour's own pages to ask a question its own router already
 * answers — and would report the beta's basic-auth 401 as a broken menu.
 *
 * A `page` entry pointing at an unpublished page is a real defect and IS
 * reported: the footer drops the link at render time, so the visitor sees a
 * column with a gap in it and nobody is told.
 */
async function collectNav(): Promise<SourceLinks[]> {
  const rows = await db
    .select({
      id: siteNavEntries.id,
      root: siteNavEntries.root,
      pageId: siteNavEntries.pageId,
      slug: sitePages.slug,
      // The draft's names where there are no published ones: the page this
      // reports is, by definition, one that is off the site.
      title: sql<string | null>`coalesce(${sitePages.published}, ${sitePages.draft}) ->> 'title'`,
      heading: sql<string | null>`coalesce(${sitePages.published}, ${sitePages.draft}) ->> 'heading'`,
    })
    .from(siteNavEntries)
    .leftJoin(sitePages, eq(sitePages.id, siteNavEntries.pageId))
    .where(and(eq(siteNavEntries.kind, "page"), isNotNull(siteNavEntries.pageId)));
  return rows.map((row) => {
    // What the menu calls it, which is what the page is called (`navLabel`):
    // the thing you would click. Named after the root it would read "Menu ·
    // Navigation · Menu", so the root is only the fallback.
    const name = row.slug ? pageMenuName(row.title, row.heading, row.slug) : null;
    return {
      source: "nav" as const,
      sourceId: row.id,
      sourceLabel: name ?? (row.root === "footer" ? "Footer" : "Menu"),
      // The tree is edited on the Pages screen; its old address only redirects.
      sourcePath: "/website",
      links: [{ kind: "page" as const, key: `page:${row.pageId}`, context: row.root === "footer" ? "Footer" : "Menu", excerpt: name ?? "" }],
    };
  });
}

// ── 2. Persisting ────────────────────────────────────────────────────────────

/**
 * Write what the scan found and forget what has gone.
 *
 * 🛑 THE LINK ROW IS UPSERTED, NEVER REPLACED. Its outcome, its dates and above
 * all the office's mark are the accumulated record for that address; a scan
 * that deleted and re-inserted would clear a mark somebody made in March
 * because a page was edited in September, and the row would come back next week
 * as if nobody had ever looked at it.
 *
 * The OCCURRENCES are the opposite: they are rebuilt every scan and anything
 * not touched by this one is deleted, which is how a link removed from a page
 * stops being reported without the editor having to tell anybody.
 */
export async function persistScan(collected: SourceLinks[], now: Date = new Date()): Promise<{ links: number; occurrences: number }> {
  const byKey = new Map<string, { kind: string; url: string }>();
  for (const src of collected) for (const l of src.links) byKey.set(l.key, { kind: l.kind, url: l.key });

  if (byKey.size > 0) {
    const values = [...byKey.values()].map((v) => ({ kind: v.kind as ExtractedLink["kind"], url: v.url }));
    // `onConflictDoUpdate` on a no-op column rather than `doNothing`, because
    // `doNothing` does not return the row and we need every id back.
    await db.insert(contentLinks).values(values).onConflictDoUpdate({ target: contentLinks.url, set: { kind: sql`excluded.kind` } });
  }

  const idByUrl = new Map<string, string>();
  if (byKey.size > 0) {
    const found = await db
      .select({ id: contentLinks.id, url: contentLinks.url })
      .from(contentLinks)
      .where(inArray(contentLinks.url, [...byKey.keys()]));
    for (const r of found) idByUrl.set(r.url, r.id);
  }

  let occurrences = 0;
  const rows = collected.flatMap((src) =>
    src.links
      .map((l) => ({ linkId: idByUrl.get(l.key), src, l }))
      .filter((r): r is { linkId: string; src: SourceLinks; l: ExtractedLink } => !!r.linkId)
      .map(({ linkId, src, l }) => ({
        linkId,
        source: src.source,
        sourceId: src.sourceId,
        sourceLabel: src.sourceLabel,
        sourcePath: src.sourcePath,
        context: l.context,
        excerpt: l.excerpt,
        seenAt: now,
      })),
  );
  // Chunked: a site with a few thousand links would otherwise build one
  // statement with tens of thousands of parameters and hit Postgres's limit.
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    await db
      .insert(contentLinkOccurrences)
      .values(chunk)
      .onConflictDoUpdate({
        target: [contentLinkOccurrences.linkId, contentLinkOccurrences.source, contentLinkOccurrences.sourceId, contentLinkOccurrences.context],
        set: { sourceLabel: sql`excluded.source_label`, sourcePath: sql`excluded.source_path`, excerpt: sql`excluded.excerpt`, seenAt: now },
      });
    occurrences += chunk.length;
  }

  await db.delete(contentLinkOccurrences).where(lt(contentLinkOccurrences.seenAt, now));
  // A link nothing points at any more, and that nobody has marked. The mark is
  // what makes it worth keeping: an address the office has already ruled on,
  // re-added to a page next year, should come back already answered rather than
  // asking the same question a second time.
  await db.delete(contentLinks).where(
    and(
      isNull(contentLinks.mark),
      sql`not exists (select 1 from content_link_occurrences o where o.link_id = ${contentLinks.id})`,
    ),
  );

  return { links: byKey.size, occurrences };
}

// ── 3. Checking ──────────────────────────────────────────────────────────────

// Each address is asked by `checkUrl` (services/link-fetch.ts), the one
// checker, which the monthly member-website check uses too.

/**
 * The addresses this run will fetch, least-recently-checked first.
 *
 * 🛑 MEMBER WEBSITES ARE EXCLUDED BY ADDRESS, not by hoping their timestamps
 * stay fresh. Those are checked monthly by
 * services/website-check.ts, which also decides whether to email the therapist,
 * and a second job on a different schedule would double the traffic those hosts
 * see from us and could tell the office one thing while the member's own
 * profile said another. `readMemberWebsiteChecks` copies that job's conclusions
 * across instead.
 *
 * 🛑 AND THE COMPARISON IS BETWEEN TWO NORMALISED ADDRESSES.
 * `member_website_checks.url` and `content_links.url` are not stored the same
 * way: a member types `https://Therapist.example.org/#about` and keeps it, and
 * this table holds whatever `normaliseUrl` made of it. Compared raw, the
 * strings differ, nothing matches, and the exclusion silently stops
 * excluding. Normalising in SQL is not possible (it is WHATWG URL parsing), so
 * the set is built here — a few hundred rows, read once per run.
 */
async function fetchQueue(staleBefore: Date): Promise<{ id: string; url: string }[]> {
  const memberChecked = new Set((await db.select({ url: memberWebsiteChecks.url }).from(memberWebsiteChecks)).map((r) => normaliseUrl(r.url)));

  const rows = await db
    .select({ id: contentLinks.id, url: contentLinks.url })
    .from(contentLinks)
    .where(and(eq(contentLinks.kind, "external"), or(isNull(contentLinks.lastCheckedAt), lt(contentLinks.lastCheckedAt, staleBefore))))
    // 🛑 `asc(sql\`… nulls first\`)` emits `… nulls first asc`, which Postgres
    // rejects as a syntax error — the direction has to come first. Written as
    // one fragment for that reason.
    .orderBy(sql`${contentLinks.lastCheckedAt} asc nulls first`);

  return rows.filter((r) => !memberChecked.has(r.url));
}

/**
 * Fetch every outstanding external link, politely.
 *
 * One request per host per second, `MAX_CONCURRENT` in flight across all hosts.
 * The per-host gap is kept by a promise chain per hostname rather than a
 * sleeping worker: workers pull from a shared cursor, so two of them landing on
 * the same host would otherwise both check "when did we last ask?", both see a
 * gap, and both fire.
 */
export async function checkOutstanding(opts: { now?: Date; fetchImpl?: FetchLike; staleAfterDays?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<{ checked: number }> {
  const now = opts.now ?? new Date();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const staleAfterDays = opts.staleAfterDays ?? 6;
  const staleBefore = new Date(now.getTime() - staleAfterDays * 24 * 60 * 60 * 1000);

  const queue = await fetchQueue(staleBefore);
  if (queue.length === 0) return { checked: 0 };

  /** Per-host serialisation: each host's next request waits for the previous
   *  one to finish AND for the gap to pass. */
  const hostGate = new Map<string, Promise<void>>();
  const paced = async (host: string, run: () => Promise<void>): Promise<void> => {
    const previous = hostGate.get(host) ?? Promise.resolve();
    const mine = previous.then(async () => {
      await run();
      await sleep(HOST_GAP_MS);
    });
    // A rejection must not poison the chain for every later link on that host.
    hostGate.set(
      host,
      mine.catch(() => undefined),
    );
    return mine;
  };

  let cursor = 0;
  let checked = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const item = queue[cursor++];
      if (!item) return;
      const host = hostnameOf(item.url);
      await paced(host, async () => {
        const result = await checkUrl(item.url, { fetchImpl, sleep });
        await recordOutcome(item.id, result, now);
        checked += 1;
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, queue.length) }, worker));
  return { checked };
}

const hostnameOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }
};

/**
 * Write one outcome.
 *
 * `broken_since` is set on the first non-ok answer and cleared the moment the
 * address recovers, so the report can say how long rather than how many times.
 * `bot_protected` and `redirected` do NOT start that clock: neither is a
 * failure, and a firewall that has refused us since March is not a link that
 * has been broken since March.
 */
async function recordOutcome(id: string, result: { outcome: LinkOutcome; statusCode: number | null; redirectTarget: string | null; blockReason?: LinkBlockReason | null }, now: Date): Promise<void> {
  const broken = isBroken(result.outcome);
  await db
    .update(contentLinks)
    .set({
      outcome: result.outcome,
      statusCode: result.statusCode,
      redirectTarget: result.redirectTarget,
      // Always written, never merged: an address that has been fixed since the
      // last run must stop carrying last week's refusal.
      blockReason: result.blockReason ?? null,
      lastCheckedAt: now,
      // A `Date` inside a raw `sql` fragment is handed to the driver unconverted
      // and throws ERR_INVALID_ARG_TYPE — Drizzle's own column mapping is what
      // normally serialises it, and a template literal bypasses that. The ISO
      // string with an explicit cast is the shape the driver accepts.
      brokenSince: broken ? sql`coalesce(${contentLinks.brokenSince}, ${now.toISOString()}::timestamptz)` : null,
    })
    .where(eq(contentLinks.id, id));
}

/**
 * Internal links, answered from our own tables.
 *
 * A `page` link is broken exactly when its target row is missing or has never
 * been published — the same test `resolvePageLinks` applies at render time,
 * where the consequence is that the anchor is silently unlinked and the reader
 * never learns the sentence lost its link.
 *
 * A `path` link resolves against the code routes first (`isCodeRoute`, derived
 * from `src/pages` and pinned by its own unit test) and then the published page
 * slugs. 🛑 ITS ONE BLIND SPOT, stated rather than hidden: `isCodeRoute` matches
 * a whole dynamic subtree, so `/events/<anything>` reads as served. A link to a
 * deleted event's own address is the one broken link this report will call OK.
 */
export async function resolveInternal(now: Date = new Date()): Promise<{ resolved: number }> {
  const rows = await db
    .select({ id: contentLinks.id, kind: contentLinks.kind, url: contentLinks.url })
    .from(contentLinks)
    .where(inArray(contentLinks.kind, ["page", "path"]));
  if (rows.length === 0) return { resolved: 0 };

  const published = await db.select({ id: sitePages.id, slug: sitePages.slug }).from(sitePages).where(isNotNull(sitePages.published));
  const liveIds = new Set(published.map((p) => p.id));
  const liveSlugs = new Set(published.map((p) => p.slug.toLowerCase()));
  // `/journal/<one part>` is an article's address when an article holds it
  // (`SHARED_PREFIXES`), which `isCodeRoute` can no longer say on its own.
  const articleSlugs = new Set((await db.select({ slug: journalArticles.slug }).from(journalArticles)).map((a) => a.slug.toLowerCase()));
  // An address a page moved AWAY from forwards to it (`site_page_redirects`),
  // so a link still written with it is "redirected", not "not found": Move to…
  // moves addresses, and every page body linking by path to a moved page
  // would otherwise go red.
  const forwards = new Map(
    (
      await db
        .select({ from: sitePageRedirects.fromSlug, to: sitePages.slug })
        .from(sitePageRedirects)
        .innerJoin(sitePages, eq(sitePages.id, sitePageRedirects.pageId))
        .where(isNotNull(sitePages.published))
    ).map((r) => [r.from.toLowerCase(), r.to] as const),
  );

  for (const row of rows) {
    let outcome: LinkOutcome;
    if (row.kind === "page") {
      const id = pageIdFromKey(row.url);
      // A `page:<slug>` marker that survived the importer can never resolve:
      // `withLiveLinks` ignores anything that is not a 36-character uuid, so the
      // href stays "#" and the link goes nowhere without ever 404ing.
      outcome = isResolvablePageKey(row.url) && id && liveIds.has(id) ? "ok" : "not_found";
    } else {
      // 🛑 THE QUERY STRING COMES OFF BEFORE RESOLVING, AND ONLY BEFORE
      // RESOLVING. `/contact?topic=Book and film reviews` is a real link on the
      // For contributors page: the address is `/contact`, and the query is an
      // argument to it. Testing the whole string against `isCodeRoute` would ask
      // whether a route called "contact?topic=..." exists, which it does not, and
      // call a working link Not found.
      //
      // The KEY keeps the query, because the reader has to recognise the link
      // they are being told about; only the test drops it.
      const clean = row.url.replace(/^\/+/, "").split(/[?#]/)[0]!.toLowerCase();
      const article = sharedSlugOf(clean);
      outcome = clean === "" || isCodeRoute(clean) || liveSlugs.has(clean) || (article !== null && articleSlugs.has(article)) ? "ok" : "not_found";
      const forwardsTo = outcome === "not_found" ? forwards.get(clean) : undefined;
      if (forwardsTo !== undefined) {
        await recordOutcome(row.id, { outcome: "redirected", statusCode: null, redirectTarget: `/${forwardsTo}` }, now);
        continue;
      }
    }
    await recordOutcome(row.id, { outcome, statusCode: null, redirectTarget: null }, now);
  }
  return { resolved: rows.length };
}

/**
 * Copy the monthly member-website run's conclusions across.
 *
 * Read, never re-fetched. `outcomeFromWebsiteCheck` turns that job's coarser
 * three-value verdict back into this report's vocabulary using the status code
 * it stored, so a member's 404 shows as "Not found" here and not as the vaguest
 * word available.
 *
 * Only the addresses that need attention are brought over. Seven hundred
 * working therapist websites are not what somebody opens this report for, they
 * are already summarised on the Find a therapist reports, and each one would be
 * a row the office can do nothing about.
 */
export async function readMemberWebsiteChecks(now: Date = new Date()): Promise<{ imported: number }> {
  const rows = await db
    .select({
      memberId: memberWebsiteChecks.memberId,
      url: memberWebsiteChecks.url,
      outcome: memberWebsiteChecks.outcome,
      statusCode: memberWebsiteChecks.statusCode,
      lastCheckedAt: memberWebsiteChecks.lastCheckedAt,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
    })
    .from(memberWebsiteChecks)
    .innerJoin(members, eq(members.id, memberWebsiteChecks.memberId));

  let imported = 0;
  for (const row of rows) {
    const outcome = outcomeFromWebsiteCheck(row);
    if (!needsAttention(outcome)) continue;
    const url = normaliseUrl(row.url);
    const [link] = await db
      .insert(contentLinks)
      .values({ kind: "external", url, outcome, statusCode: row.statusCode, lastCheckedAt: row.lastCheckedAt })
      .onConflictDoUpdate({ target: contentLinks.url, set: { outcome, statusCode: row.statusCode, lastCheckedAt: row.lastCheckedAt } })
      .returning({ id: contentLinks.id });
    if (!link) continue;
    await db
      .insert(contentLinkOccurrences)
      .values({
        linkId: link.id,
        source: "member",
        sourceId: row.memberId,
        sourceLabel: nameOf(row),
        sourcePath: `/people/${row.memberId}`,
        context: "Website",
        excerpt: url,
        seenAt: now,
      })
      .onConflictDoUpdate({
        target: [contentLinkOccurrences.linkId, contentLinkOccurrences.source, contentLinkOccurrences.sourceId, contentLinkOccurrences.context],
        set: { sourceLabel: nameOf(row), seenAt: now },
      });
    imported += 1;
  }
  return { imported };
}

// ── The run ──────────────────────────────────────────────────────────────────

export type ContentLinkScanReport = { links: number; occurrences: number; checked: number; resolved: number; imported: number };

/**
 * The whole thing: scan, resolve, import, fetch.
 *
 * The order matters. Persisting first means the report's "where it appears" is
 * correct within a second of the job starting, while the fetching — which is
 * minutes — is still going; every row carries its own `last checked` date, so a
 * half-finished run reads as a half-finished run rather than as a verdict.
 *
 * The member-website import runs BEFORE the fetch pass, so an address that is
 * both on a page and on a therapist's profile already has its outcome and its
 * timestamp when `fetchQueue` looks, and the subquery keeps it out regardless.
 */
export async function runContentLinkScan(opts: { now?: Date; fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void>; staleAfterDays?: number } = {}): Promise<ContentLinkScanReport> {
  const now = opts.now ?? new Date();
  const { links, occurrences, resolved, imported } = await rescanContent(now);
  const { checked } = await checkOutstanding({ now, fetchImpl: opts.fetchImpl, sleep: opts.sleep, staleAfterDays: opts.staleAfterDays });
  return { links, occurrences, checked, resolved, imported };
}

/**
 * The three passes that touch nothing but our own database.
 *
 * Separate from the fetching because it is FAST — reading every content table
 * and extracting is a second, where the fetching is minutes — and because that
 * makes "Check now" answer immediately with a report whose "where it appears"
 * is already correct and whose internal links are already resolved, while the
 * external addresses are still being asked in the background.
 *
 * It also means the button does not make a request handler wait on somebody
 * else's servers, which it could not do anyway: a few hundred addresses at one
 * a second is well past any sensible upstream timeout.
 */
export async function rescanContent(now: Date = new Date()): Promise<{ links: number; occurrences: number; resolved: number; imported: number }> {
  const collected = await collectLinks();
  const { links, occurrences } = await persistScan(collected, now);
  const { resolved } = await resolveInternal(now);
  const { imported } = await readMemberWebsiteChecks(now);
  return { links, occurrences, resolved, imported };
}

// ── Reading it back ──────────────────────────────────────────────────────────

export type BrokenLinkRow = {
  id: string;
  kind: string;
  /** The address as stored. For a page link, `page:<uuid>` — the view resolves
   *  it to a name from the occurrence it came from. */
  url: string;
  outcome: LinkOutcome;
  statusCode: number | null;
  redirectTarget: string | null;
  /** Why we declined to fetch it, when we did. See `blockedTarget`. */
  blockReason: LinkBlockReason | null;
  lastCheckedAt: string | null;
  brokenSince: string | null;
  mark: LinkMark | null;
  markOutcome: LinkOutcome | null;
  markedAt: string | null;
  markedByName: string | null;
  /** Silenced: marked, and still doing what it was doing when it was marked. */
  silenced: boolean;
  places: { source: LinkSource; sourceId: string; label: string; path: string | null; context: string; excerpt: string }[];
};

export type BrokenLinkReport = {
  rows: BrokenLinkRow[];
  /** `redirected` is its own figure, beside `broken` and never inside it: a
   *  redirect that lands is a working link. */
  counts: { attention: number; broken: number; redirected: number; silenced: number; ok: number; total: number };
  lastRunAt: string | null;
};

/**
 * The report.
 *
 * `website:read`, because the section that owns most of this data is the one
 * whose editor fixes it (docs/reports.md — authorisation is anchored to the
 * data's own section, never to a separate reports capability). It reaches
 * journal, events and email content too, and that is the one place this rule
 * bends: a broken link is a property of the website, and splitting the list by
 * which admin owns the page it sits on would produce four partial reports and
 * no answer to "is the site sound".
 */
export async function brokenLinkReport(actor: Actor, opts: { includeSilenced?: boolean; includeOk?: boolean; includeRedirected?: boolean } = {}): Promise<BrokenLinkReport> {
  assertSection(actor, "website", "read");

  const links = await db
    .select({
      id: contentLinks.id,
      kind: contentLinks.kind,
      url: contentLinks.url,
      outcome: contentLinks.outcome,
      statusCode: contentLinks.statusCode,
      redirectTarget: contentLinks.redirectTarget,
      blockReason: contentLinks.blockReason,
      lastCheckedAt: contentLinks.lastCheckedAt,
      brokenSince: contentLinks.brokenSince,
      mark: contentLinks.mark,
      markOutcome: contentLinks.markOutcome,
      markedAt: contentLinks.markedAt,
      markedByFullName: members.fullName,
      markedByFirst: members.firstName,
      markedByLast: members.lastName,
    })
    .from(contentLinks)
    .leftJoin(members, eq(members.id, contentLinks.markedBy))
    .orderBy(desc(contentLinks.brokenSince), asc(contentLinks.url));

  const places = await db
    .select({
      linkId: contentLinkOccurrences.linkId,
      source: contentLinkOccurrences.source,
      sourceId: contentLinkOccurrences.sourceId,
      label: contentLinkOccurrences.sourceLabel,
      path: contentLinkOccurrences.sourcePath,
      context: contentLinkOccurrences.context,
      excerpt: contentLinkOccurrences.excerpt,
    })
    .from(contentLinkOccurrences)
    .orderBy(asc(contentLinkOccurrences.sourceLabel));
  // 🛑 A MEMBER OCCURRENCE CARRIES A PERSON, AND `website_editor` IS THE ONE
  // ROLE THAT REACHES THIS REPORT WITHOUT REACHING PEOPLE. docs/roles.md is
  // emphatic — "no member records at any level" — and this report was handing
  // that role a therapist's full name beside a link to `/people/<id>`, on a
  // screen its own rail links to. The URL stays: it is already public on the
  // Find a therapist listing, it is the thing the report is about, and without
  // it the row could not be read at all. The NAME and the person link go, which
  // is the record the role is not entitled to. (Dropping the rows entirely was
  // the alternative and is worse: it would tell the person who fixes the site's
  // links that a dead address is not there.)
  const seesPeople = roleCan(actor, "people", "read");

  const placesByLink = new Map<string, BrokenLinkRow["places"]>();
  for (const p of places) {
    const seen = placesByLink.get(p.linkId) ?? [];
    const hidePerson = p.source === "member" && !seesPeople;
    // The member id is itself the person record's handle, so it goes too; the
    // row still needs something unique to be keyed by, and its position in this
    // link's own list is that and nothing more.
    const sourceId = hidePerson ? `hidden-${seen.length}` : p.sourceId;
    placesByLink.set(p.linkId, [
      ...seen,
      { source: p.source, sourceId, label: hidePerson ? "A listed member" : p.label, path: hidePerson ? null : p.path, context: p.context, excerpt: p.excerpt },
    ]);
  }

  const all: BrokenLinkRow[] = links.map((l) => ({
    id: l.id,
    kind: l.kind,
    url: l.url,
    outcome: l.outcome,
    statusCode: l.statusCode,
    redirectTarget: l.redirectTarget,
    blockReason: l.blockReason,
    lastCheckedAt: l.lastCheckedAt?.toISOString() ?? null,
    brokenSince: l.brokenSince?.toISOString() ?? null,
    mark: l.mark,
    markOutcome: l.markOutcome,
    markedAt: l.markedAt?.toISOString() ?? null,
    markedByName: nameOf({ fullName: l.markedByFullName, firstName: l.markedByFirst, lastName: l.markedByLast }) || null,
    silenced: isSilenced({ mark: l.mark, markOutcome: l.markOutcome, outcome: l.outcome }),
    places: placesByLink.get(l.id) ?? [],
  }));

  const counts = summarise(all);
  const rows = all.filter((r) => {
    if (r.silenced) return opts.includeSilenced === true;
    // A redirect that lands is a working link with a stale address: behind its
    // own filter, like the working majority, and not in the default view.
    if (r.outcome === "redirected") return opts.includeRedirected === true;
    if (!needsAttention(r.outcome)) return opts.includeOk === true;
    return true;
  });

  const lastRunAt = all.reduce<string | null>((latest, r) => (r.lastCheckedAt && (!latest || r.lastCheckedAt > latest) ? r.lastCheckedAt : latest), null);
  return { rows, counts, lastRunAt };
}

/** The figures, computed over EVERY link and not over the filtered view — a
 *  count that changed when you toggled a filter would be describing the screen
 *  rather than the site. */
function summarise(all: BrokenLinkRow[]): BrokenLinkReport["counts"] {
  let attention = 0;
  let broken = 0;
  let redirected = 0;
  let silenced = 0;
  let ok = 0;
  for (const r of all) {
    if (r.silenced) silenced += 1;
    else if (needsAttention(r.outcome)) {
      attention += 1;
      if (isBroken(r.outcome)) broken += 1;
    } else if (r.outcome === "redirected") redirected += 1;
    else if (r.outcome === "ok") ok += 1;
  }
  return { attention, broken, redirected, silenced, ok, total: all.length };
}

/** The two figures the Reports index card carries. Cheap enough to run beside
 *  every other report's overview on the index. */
export async function brokenLinkCounts(actor: Actor): Promise<{ attention: number; broken: number }> {
  assertSection(actor, "website", "read");
  const [row] = await db
    .select({
      // The same three outcomes `needsAttention` leaves out, in SQL: `ok`,
      // `unchecked` and `redirected`, which is a working
      // link and has its own figure on the report rather than a place in this.
      attention: sql<number>`count(*) filter (where ${contentLinks.outcome} not in ('ok','unchecked','redirected') and (${contentLinks.mark} is null or ${contentLinks.markOutcome} is distinct from ${contentLinks.outcome}))`,
      broken: sql<number>`count(*) filter (where ${contentLinks.outcome} in ('not_found','server_error','timeout','unreachable') and (${contentLinks.mark} is null or ${contentLinks.markOutcome} is distinct from ${contentLinks.outcome}))`,
    })
    .from(contentLinks);
  return { attention: Number(row?.attention ?? 0), broken: Number(row?.broken ?? 0) };
}

// ── The mark ─────────────────────────────────────────────────────────────────

/**
 * Record what the office concluded, or take it back.
 *
 * `website:write`, not read: this changes what everyone else sees.
 *
 * The mark is stamped against the outcome the link has RIGHT NOW, which is what
 * makes it self-expiring — see `markStillApplies`. Marking a link whose outcome
 * has changed since the screen was drawn therefore silences what it is doing
 * now, not what it was doing when the page loaded, which is the honest
 * behaviour: the reader was looking at a row and the row is the address.
 */
export async function markLink(actor: Actor, linkId: string, mark: LinkMark | null): Promise<BrokenLinkRow["mark"]> {
  assertSection(actor, "website", "write");
  // ServiceError, not Error: `jsonRoute` maps the union onto a status, and a
  // bare throw becomes a 500 HTML page on a JSON route. A bad mark is the
  // caller's fault (400) and a link that is not there is a 404.
  if (mark !== null && !isLinkMark(mark)) throw new ServiceError("invalid", `Unknown mark: ${String(mark)}`);

  if (mark === null) {
    const cleared = await db.update(contentLinks).set({ mark: null, markOutcome: null, markedBy: null, markedAt: null }).where(eq(contentLinks.id, linkId)).returning({ id: contentLinks.id });
    if (cleared.length === 0) throw new ServiceError("not_found", "No such link");
    return null;
  }
  const [current] = await db.select({ outcome: contentLinks.outcome }).from(contentLinks).where(eq(contentLinks.id, linkId));
  if (!current) throw new ServiceError("not_found", "No such link");
  await db
    .update(contentLinks)
    .set({ mark, markOutcome: current.outcome, markedBy: actor?.id ?? null, markedAt: new Date() })
    .where(eq(contentLinks.id, linkId));
  return mark;
}
