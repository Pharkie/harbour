import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { members, sitePageRedirects, sitePageVersions, sitePages } from "../db/schema/index.js";
import { sanitizePageHtml } from "../lib/html-sanitize.js";
import { JOURNAL_PAGE_SLUGS, isJournalPage, nameFromSlug } from "../lib/site-routes.js";
import { isFieldPage } from "../lib/site-fields.js";
import { circularScoped, roleCan } from "../lib/capabilities.js";
import { homePageKeys } from "../lib/role-homes.js";
import {
  isUuid,
  isValidSlug,
  normaliseSlug,
  pageStatus,
  parsePageContent,
  type PageStatus,
  type PublishFrom,
  type SitePageContent,
} from "../lib/site-blocks.js";
import { pageIdsUnderPage, pageIdsUnderSection, pageMenuName } from "../lib/site-nav.js";
import { planAddresses, type AddressChange } from "../lib/page-address.js";
import { parseOfflineSections, serialiseOfflineSections, type AppSectionKey } from "../lib/site-sections.js";
import { recordAudit } from "./audit.js";
import { assertAddressFree, assertMayActOnJournalPage, assertAddressesFree, assertKeyKeepsForward, auditAddresses, auditDroppedForwards, invalidateLivePathsCache, livePagePaths, writeAddresses, type DroppedForward } from "./site-addresses.js";
import { placePageInNav } from "./site-nav-edit.js";
import { invalidateFooterCache } from "./site-nav-read.js";
import { assertFitsTopMenu, assertNotInNav, invalidateNavCache, invalidateRailCache, menuAddressNodes, navSubtree, pageInNav, releasePageFromNav } from "./site-nav.js";
import { assertSection, sectionRefusal, ServiceError, type Actor } from "./authz.js";
import { setOfflineSections, storedOfflineSections } from "./settings.js";
import { nameOf } from "../lib/member-name.js";

// Editable content pages — the service half of Harbour → Website → Pages.
// docs/website-editing.md carries the boundary: if a page is listed here the
// Society can change it, and if it isn't, it's a developer job.
//
// A page holds TWO whole snapshots, `draft` and `published`. Publishing copies
// one over the other, so it cannot half-apply and a half-finished edit cannot
// be public. Everything the public site reads comes from `published`.

export type PageSummary = {
  id: string;
  slug: string;
  title: string;
  heading: string;
  status: PageStatus;
  publishedAt: string | null;
  updatedAt: string;
};

export type PageDetail = PageSummary & { draft: SitePageContent; published: SitePageContent | null };

/**
 * Clean the body on its way IN. It is rendered with `set:html`, a stored-XSS
 * sink, so this is the chokepoint, not a convention to remember at each call
 * site. (Render still re-sanitises.)
 */
function sanitizeContent(content: SitePageContent): SitePageContent {
  return { ...content, body: content.body ? sanitizePageHtml(content.body) : content.body };
}

const toSummary = (row: typeof sitePages.$inferSelect): PageSummary => {
  const draft = parsePageContent(row.draft);
  const published = row.published ? parsePageContent(row.published) : null;
  return {
    id: row.id,
    slug: row.slug,
    title: draft.title,
    heading: draft.heading,
    // `publishedAt` survives being taken offline, which is what makes "we took
    // this down" distinguishable from "we never put it up".
    status: pageStatus(draft, published, row.publishedAt != null),
    publishedAt: row.publishedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
};

/**
 * The gate for one page. The journal's own pages (`JOURNAL_PAGE_SLUGS`) are
 * the Journal's: Website or Journal reads them, only Journal changes them
 * (ruling of 27 Nov: "edited under Journal by journal admins, not under Website";
 * a superadmin holds both). A page keyed for a role's home (lib/role-homes.ts:
 * the Circular's) is that role's too, to read and to change. Every other page
 * is Website's. Moving, deleting and creating stay Website's (`assertSection`
 * below), and moving or deleting a journal page needs Journal as well.
 *
 * An id that names no page answers as a Website page would, so a refusal
 * never says whether the page exists.
 */
export async function assertPageAccess(actor: Actor, id: string, level: "read" | "write"): Promise<void> {
  const [row] = isUuid(id) ? await db.select({ slug: sitePages.slug, systemKey: sitePages.systemKey }).from(sitePages).where(eq(sitePages.id, id)).limit(1) : [];
  if (row && isJournalPage(row.slug)) {
    if (roleCan(actor, "journal", level)) return;
    if (level === "read" && roleCan(actor, "website", "read")) return;
    throw sectionRefusal(actor, "journal", level);
  }
  if (row?.systemKey && homePageKeys(actor).includes(row.systemKey)) return;
  if (roleCan(actor, "website", level)) return;
  throw sectionRefusal(actor, "website", level);
}

/** The page is one the actor works in as their role's home (not the Journal's, which is by address). */
const isHomePage = (actor: Actor, row: { systemKey: string | null }): boolean => row.systemKey != null && homePageKeys(actor).includes(row.systemKey);

/**
 * 🛑 A JOURNAL ADMIN'S UNPUBLISH OR PUBLISH TAKES ONLY JOURNAL PAGES WITH IT.
 * A page filed under a journal page in the menu goes off and comes back with
 * it; one that is not the journal's is Website's to take off, so a caller
 * without Website is refused rather than carrying it. Nor does a caller without
 * Journal carry a journal page, whatever else they may change.
 */
export async function assertCarriesOnlyWhatItMay(actor: Actor, carried: { id: string; slug: string; systemKey: string | null }[], act: string): Promise<void> {
  for (const p of carried) await assertMayActOnJournalPage(actor, p, act);
  if (roleCan(actor, "website", "write")) return;
  if (carried.some((p) => !isJournalPage(p.slug) && !isHomePage(actor, p))) {
    throw new ServiceError("forbidden", "Pages that are not yours to change are filed under this one in the menu, so a Website editor takes it off the site or puts it back.");
  }
}

/**
 * The pages a staff member can find, as their screens show them: every page
 * for Website; for a Journal admin, the journal's own pages and the published
 * pages their link picker offers (find_pages, services/mcp-website.ts).
 */
export async function findablePages(actor: Actor): Promise<PageSummary[]> {
  if (roleCan(actor, "website", "read")) return listPages(actor);
  if (!circularScoped(actor, "write")) assertSection(actor, "journal", "read");
  const rows = await db.select().from(sitePages).orderBy(asc(sitePages.slug));
  return rows.filter((r) => isJournalPage(r.slug) || isHomePage(actor, r) || r.published !== null).map(toSummary);
}

/** The journal's own pages, for Admin > Journal. */
export async function listJournalPages(actor: Actor): Promise<PageSummary[]> {
  assertSection(actor, "journal", "read");
  const rows = await db.select().from(sitePages).where(inArray(sitePages.slug, [...JOURNAL_PAGE_SLUGS]));
  return JOURNAL_PAGE_SLUGS.flatMap((slug) => rows.filter((r) => r.slug === slug).map(toSummary));
}

/** The pages `actor` works in as their role's home (lib/role-homes.ts). */
async function listHomePages(actor: Actor): Promise<PageSummary[]> {
  const keys = homePageKeys(actor);
  const rows = await db.select().from(sitePages).where(inArray(sitePages.systemKey, keys)).orderBy(asc(sitePages.slug));
  return rows.map(toSummary);
}

export async function listPages(actor: Actor): Promise<PageSummary[]> {
  // A role with a home sees its own pages and no others.
  if (!roleCan(actor, "website", "read") && homePageKeys(actor).length) return listHomePages(actor);
  assertSection(actor, "website", "read");
  const rows = await db.select().from(sitePages).orderBy(asc(sitePages.slug));
  return rows.map(toSummary);
}

/** One page that would come off the site with another — what the confirmation
 *  lists, and what `unpublishPage` then takes. */
export type CarriedPage = { id: string; slug: string; systemKey: string | null; name: string; published: boolean };

/**
 * Every page under this one in the site's navigation, named as a person would
 * recognise it.
 *
 * 🛑 NO ACTOR, like `pageInNav` in site-nav.ts: this is a fact the Website
 * section reads on its own behalf, after its own capability check. The two
 * callers are `unpublishPage` below and the inbound-links route, which is
 * already gated by `pagesLinkingTo`.
 *
 * The rule itself is `pageIdsUnderPage` in lib/site-nav.ts, so the dialog that
 * lists these by name and the act that takes them off cannot disagree.
 */
export async function pagesUnderPage(pageId: string): Promise<CarriedPage[]> {
  if (!isUuid(pageId)) return [];
  const ids = pageIdsUnderPage(await navSubtree(), pageId);
  if (!ids.length) return [];
  const rows = await db
    .select({ id: sitePages.id, slug: sitePages.slug, systemKey: sitePages.systemKey, draft: sitePages.draft, published: sitePages.published })
    .from(sitePages)
    .where(inArray(sitePages.id, ids))
    .orderBy(asc(sitePages.slug));
  return rows.map((r) => {
    // 🛑 THE NAME ITS ROW SHOWS: one name per page. The tree calls a page
    // `pageMenuName` over its published words, the draft's where it has none
    // (site-nav-edit.ts, content-links.ts), so this does too, and the dialog
    // lists what the rows say.
    const names = parsePageContent(r.published ?? r.draft);
    return { id: r.id, slug: r.slug, systemKey: r.systemKey, name: pageMenuName(names.title, names.heading, r.slug), published: r.published != null };
  });
}

export async function getPage(actor: Actor, id: string): Promise<PageDetail | null> {
  await assertPageAccess(actor, id, "read");
  if (!isUuid(id)) return null;
  const [row] = await db.select().from(sitePages).where(eq(sitePages.id, id)).limit(1);
  if (!row) return null;
  return {
    ...toSummary(row),
    draft: parsePageContent(row.draft),
    published: row.published ? parsePageContent(row.published) : null,
  };
}

/** Validate a slug for a NEW page, or for one being moved. The rules are
 *  `assertAddressFree`'s (services/site-addresses.ts), which Move to… in the
 *  menu applies too. */
async function assertSlugFree(slug: string, exceptId?: string): Promise<void> {
  await assertAddressFree(slug, exceptId ? [exceptId] : []);
}

/**
 * A page taking an address drops any redirect that pointed away from it.
 *
 * The catch-all looks a page up before it looks a redirect up, so such a
 * redirect is already dead; kept, it would be listed under the OTHER page as an
 * address still forwarding there, which is false.
 */
async function claimSlug(slug: string): Promise<DroppedForward[]> {
  return db
    .delete(sitePageRedirects)
    .where(eq(sitePageRedirects.fromSlug, slug))
    .returning({ id: sitePageRedirects.id, fromSlug: sitePageRedirects.fromSlug, pageId: sitePageRedirects.pageId });
}

/**
 * Create a page, and put it where the person said it goes.
 *
 * 🛑 `navParent` IS WHY THIS TAKES A TRANSACTION. The dialog asks where the
 * page goes, so the page and its place happen together or neither does: a page
 * that exists with no navigation is reachable only by its address or the
 * sitemap, the orphan the question exists to prevent.
 *
 * `"menu"` is the top menu, a uuid is a tree entry, and ABSENT is not placed at
 * all, which is the API's contract.
 */
export async function createPage(
  actor: Actor,
  input: { slug: string; title: string; heading: string; navParent?: string; wpPostId?: number },
): Promise<PageDetail> {
  assertSection(actor, "website", "write");
  const slug = normaliseSlug(input.slug);
  await assertSlugFree(slug);
  await assertKeyKeepsForward(actor, slug);
  const heading = input.heading.trim();
  if (!heading) throw new ServiceError("invalid", "Give the page a heading");
  const draft: SitePageContent = {
    title: input.title.trim() || heading,
    heading,
    description: "",
    body: "",
  };
  const dropped = await claimSlug(slug);
  const [row] = await db.transaction(async (tx) => {
    const inserted = await tx.insert(sitePages).values({ slug, draft, wpPostId: input.wpPostId ?? null, updatedBy: actor?.id ?? null }).returning();
    if (input.navParent) {
      await placePageInNav(tx, inserted[0]!.id, input.navParent, heading);
    }
    return inserted;
  });
  // subjectId is a MEMBERS foreign key (see the audit_log schema) — a page id
  // there fails the constraint, and recordAudit swallows it by design, so every
  // entry would silently vanish. The page goes in the label and the detail.
  await recordAudit({ actor, action: "website.page_created", subjectLabel: `/${slug}`, detail: { pageId: row!.id } });
  await auditDroppedForwards(actor, dropped);
  return { ...toSummary(row!), draft, published: null };
}

export async function saveDraft(
  actor: Actor,
  id: string,
  input: { content: SitePageContent; expectedUpdatedAt?: string | null },
): Promise<PageDetail> {
  await assertPageAccess(actor, id, "write");
  if (!isUuid(id)) throw new ServiceError("not_found", "That page no longer exists");
  const [row] = await db.transaction(async (tx) => {
    // Hold the row lock through the token check and write so two editors
    // cannot both save the same revision. Compare at the millisecond precision
    // of the browser's ISO token, even when the database holds microseconds.
    const [existing] = await tx.select().from(sitePages).where(eq(sitePages.id, id)).for("update");
    if (!existing) throw new ServiceError("not_found", "That page no longer exists");

    if (input.expectedUpdatedAt && input.expectedUpdatedAt !== existing.updatedAt.toISOString()) {
      throw new ServiceError(
        "invalid",
        "Somebody else has saved this page since you opened it. Copy anything you want to keep, then reload to see their version.",
      );
    }

    // 🛑 THE ADDRESS IS NOT PART OF THE DRAFT, and saveDraft will not change it.
    // "Save draft" is the "nothing is public yet" button, and an address saved
    // with it would move the LIVE page and start forwarding the old one. There is
    // only one live address, so a page cannot hold a draft one without serving
    // two: moving is its own deliberate act, `movePage` below.

    const content = sanitizeContent(parsePageContent(input.content));
    if (!content.heading.trim()) throw new ServiceError("invalid", "Give the page a heading");

    // Advance the client-visible token on every save, even if the clock
    // has not advanced since the stored timestamp.
    return tx.update(sitePages)
      .set({ draft: content, updatedAt: sql`greatest(clock_timestamp(), ${sitePages.updatedAt} + interval '1 millisecond')`, updatedBy: actor?.id ?? null })
      .where(eq(sitePages.id, id))
      .returning();
  });

  // A person's draft save is NOT audited. A draft is private working state, and
  // an entry per auto-save would bury the two that matter (published, deleted).
  // 🛑 A KEY'S IS: everything an agent writes is audited,
  // by whichever route it came.
  if (actor?.viaKey) await recordAudit({ actor, action: "website.page_draft_changed", subjectLabel: `/${row!.slug}`, detail: { pageId: id } });
  return {
    ...toSummary(row!),
    draft: row!.draft,
    published: row!.published ? parsePageContent(row!.published) : null,
  };
}

/**
 * Change a page's web address. Separate from saving, because for a published
 * page this IS the change: the page moves the instant it is called and the old
 * address starts forwarding. The caller is expected to have said so.
 *
 * 🛑 THE PAGES UNDER IT IN THE MENU FOLLOW: an address follows where the page
 * sits. Renaming `/about/governance` to `/about/running-the-society` moves each
 * page filed under Governance with it, keeping its own last part, each with a
 * redirect: the rule Move to… follows (`lib/page-address.ts`), so the editor
 * and the tree cannot disagree about where a child lives.
 */
export async function movePage(actor: Actor, id: string, newSlug: string): Promise<PageDetail> {
  assertSection(actor, "website", "write");
  if (!isUuid(id)) throw new ServiceError("not_found", "That page no longer exists");
  const [existing] = await db.select().from(sitePages).where(eq(sitePages.id, id)).limit(1);
  if (!existing) throw new ServiceError("not_found", "That page no longer exists");

  // 🛑 NOT THE HOMEPAGE: `/` is code, and this record only holds its words.
  if (isFieldPage(existing.slug)) throw new ServiceError("invalid", "The homepage stays at its address.");
  const slug = normaliseSlug(newSlug);
  if (slug === existing.slug) return (await getPage(actor, id))!;

  const changes = await planMove(id, existing.slug, slug);
  await assertAddressesFree(changes, actor);

  // ONE TRANSACTION: the page and its redirects land together, so a failure
  // can never leave the page moved with its old address dead.
  let dropped: DroppedForward[] = [];
  const [row] = await db.transaction(async (tx) => {
    dropped = await writeAddresses(tx, changes);
    return tx.update(sitePages).set({ updatedAt: new Date(), updatedBy: actor?.id ?? null }).where(eq(sitePages.id, id)).returning();
  });
  // A menu item points at the ROW, so the menu follows the page by itself, but
  // the CACHED menu still holds the old address and would serve it for the
  // length of the TTL. The chrome's live set is keyed on the address, so it is
  // stale for the same reason.
  invalidateNavCache();
  // Same for the rails and the footer: an entry points at the ROW, but the
  // CACHED tree still holds the address it resolved to before the move.
  // 🛑 THREE CACHES: the footer keeps its own.
  invalidateRailCache();
  invalidateFooterCache();
  invalidateLivePathsCache();
  await auditAddresses(actor, changes, dropped);
  return {
    ...toSummary(row!),
    draft: parsePageContent(row!.draft),
    published: row!.published ? parsePageContent(row!.published) : null,
  };
}

/** Every address a move changes: the page's own, and the pages under it in
 *  the menu, each keeping its own last part (`movePage`). */
async function planMove(id: string, from: string, slug: string): Promise<AddressChange[]> {
  const nodes = await menuAddressNodes();
  const entry = nodes.find((n) => n.pageId === id);
  const changes = entry ? planAddresses(nodes, entry.id, entry.parentId, { startSlug: slug }) : [];
  return changes.some((c) => c.pageId === id) ? changes : [{ pageId: id, from, to: slug }];
}

/** What `movePage` would change, for a held move's card (services/agent-website.ts).
 *  NO ACTOR, like `pagesUnderPage`: read after the caller's own check. */
export async function planPageMove(id: string, newSlug: string): Promise<AddressChange[]> {
  const [existing] = await db.select({ slug: sitePages.slug }).from(sitePages).where(eq(sitePages.id, id)).limit(1);
  if (!existing) throw new ServiceError("not_found", "That page no longer exists");
  return planMove(id, existing.slug, normaliseSlug(newSlug));
}

/**
 * Put one page on the site, inside the caller's transaction, and say which
 * words it went with. Every route that puts a page on the site comes here, so
 * the markers and the kept words are cleared in one place: the page is on the
 * site on its own terms, whatever took it off.
 *
 * 🛑 `"last-published"` IS AN UNDO, NOT A PUBLISH. The page goes back with the
 * words it came off with, so an edit saved and never published stays a draft
 * and shows as Unpublished changes, and nothing goes live that was not live
 * before. `publishedAt` and `publishedBy` stay as they were and no version row
 * is written: nothing new went on the site. A page with nothing kept (never on
 * the site, or off since before the site kept what came off) has only its
 * draft, and goes with that, which IS a publish.
 */
async function goLive(
  tx: DbOrTx,
  page: { id: string; draft: unknown; lastPublished: unknown },
  from: PublishFrom,
  actor: Actor,
  now: Date,
  carried = false,
): Promise<{ content: SitePageContent; from: PublishFrom }> {
  const by = actor?.id ?? null;
  // A page carried back by another page's or a section's Publish keeps its
  // `updatedAt`: that is the editor's conflict token (`saveDraft`), and nobody
  // touched this page's words. See `unpublishPage`.
  const cleared = { unpublishedWithPageId: null, unpublishedWithSection: null, lastPublished: null, ...(carried ? {} : { updatedAt: now, updatedBy: by }) };
  if (from === "last-published" && page.lastPublished) {
    const content = parsePageContent(page.lastPublished);
    await tx.update(sitePages).set({ published: content, ...cleared }).where(eq(sitePages.id, page.id));
    return { content, from };
  }
  // ONE assignment: published becomes exactly what the draft is. Copying field
  // by field is how a publish half-applies.
  const content = parsePageContent(page.draft);
  await tx.update(sitePages).set({ published: content, publishedAt: now, publishedBy: by, ...cleared }).where(eq(sitePages.id, page.id));
  return { content, from: "draft" };
}

/**
 * A version row for words that have just gone on the site from a draft.
 *
 * Written AFTER the page is live, and its failure is not allowed to undo the
 * publish — same reasoning as recordAudit. A missing history entry is a smaller
 * harm than a publish that reports success and didn't happen.
 */
async function recordVersion(pageId: string, slug: string, content: SitePageContent, actor: Actor, label: string): Promise<void> {
  try {
    await db.insert(sitePageVersions).values({ pageId, content, publishedBy: actor?.id ?? null, publishedByLabel: label });
  } catch (e) {
    console.error("[site-pages] failed to record version for", slug, e);
  }
}

/** Put back the pages that came off with a page or a section, each as it was.
 *  The caller has already chosen which: the ones naming the act. */
async function putBack(
  tx: DbOrTx,
  back: { id: string; slug: string; draft: unknown; lastPublished: unknown }[],
  actor: Actor,
  now: Date,
): Promise<{ id: string; slug: string; content: SitePageContent; from: PublishFrom }[]> {
  const done: { id: string; slug: string; content: SitePageContent; from: PublishFrom }[] = [];
  for (const page of back) done.push({ id: page.id, slug: page.slug, ...(await goLive(tx, page, "last-published", actor, now, true)) });
  return done;
}

/**
 * Publish a page: the editor's Publish, and the Pages screen's on a row.
 *
 * `from` is which words. The editor sends the draft, because Publish there
 * puts the words in the editor on the site. The row sends `"last-published"`,
 * because a row shows no words: a page taken off and put back comes back as it
 * was, and one never on the site has only its draft.
 */
/**
 * `expectedUpdatedAt`, from a save just made (a key's change of a live page,
 * services/agent-changes.ts `changeLivePage`): the page is locked in the
 * publish's transaction and published only if nobody has saved it since, so an
 * editor's draft saved in between never goes live as the key's.
 */
export async function publishPage(actor: Actor, id: string, from: PublishFrom = "draft", expectedUpdatedAt?: string): Promise<PageDetail> {
  await assertPageAccess(actor, id, "write");
  const [existing] = await db.select().from(sitePages).where(eq(sitePages.id, id)).limit(1);
  if (!existing) throw new ServiceError("not_found", "That page no longer exists");
  // A row's Publish on a page already on the site has nothing to put back.
  // Publishing the draft here would be the editor's act done from a screen
  // that never showed the words.
  if (from === "last-published" && existing.published) return (await getPage(actor, id))!;
  const goesFrom: PublishFrom = from === "last-published" && existing.lastPublished ? "last-published" : "draft";
  const words = parsePageContent(goesFrom === "draft" ? existing.draft : existing.lastPublished);
  if (goesFrom === "draft" && !words.heading.trim()) {
    throw new ServiceError("invalid", "Give the page a heading before publishing it");
  }
  // The header draws a top-menu page under the name these words give it.
  if (await pageInNav(id)) assertFitsTopMenu(pageMenuName(words.title, words.heading, existing.slug));
  const now = new Date();
  await assertCarriesOnlyWhatItMay(actor, await db.select({ id: sitePages.id, slug: sitePages.slug, systemKey: sitePages.systemKey }).from(sitePages).where(eq(sitePages.unpublishedWithPageId, id)), "Putting it back on the site");

  // 🛑 AND THE PAGES THAT CAME OFF WITH IT GO BACK, AND ONLY THOSE. A page the
  // office had already unpublished before the section went is not in this list,
  // so it stays unpublished: the undo restores what the act took, never more.
  // Each goes back with the words it came off with, not its draft: whoever
  // pressed Publish here has not seen those drafts.
  const { self, back } = await db.transaction(async (tx) => {
    if (expectedUpdatedAt) {
      const [locked] = await tx.select({ updatedAt: sitePages.updatedAt }).from(sitePages).where(eq(sitePages.id, id)).for("update");
      if (locked?.updatedAt.toISOString() !== expectedUpdatedAt || existing.updatedAt.toISOString() !== expectedUpdatedAt) {
        throw new ServiceError("invalid", "Somebody saved this page while the change ran, so it was not published. Read it again before asking.");
      }
    }
    const self = await goLive(tx, existing, goesFrom, actor, now);
    const carried = await tx
      .select({ id: sitePages.id, slug: sitePages.slug, draft: sitePages.draft, lastPublished: sitePages.lastPublished })
      .from(sitePages)
      .where(eq(sitePages.unpublishedWithPageId, id));
    return { self, back: await putBack(tx, carried, actor, now) };
  });

  const label = await actorLabel(actor);
  if (self.from === "draft") await recordVersion(id, existing.slug, self.content, actor, label);
  for (const child of back) {
    if (child.from === "draft") await recordVersion(child.id, child.slug, child.content, actor, label);
    await recordAudit({ actor, action: "website.page_published", subjectLabel: `/${child.slug}`, detail: { pageId: child.id, withPage: `/${existing.slug}`, from: child.from } });
  }
  // A rail entry and a footer link resolve their names by the same rule as the
  // header (`labelOf` over `pageMenuName`), so publishing a renamed page renames
  // it in all three, and all three caches go.
  invalidateNavCache();
  invalidateRailCache();
  invalidateFooterCache();
  // And the page is back in the footer and its section rail the moment it is
  // live, not up to a TTL later.
  invalidateLivePathsCache();
  await recordAudit({ actor, action: "website.page_published", subjectLabel: `/${existing.slug}`, detail: { pageId: id, from: self.from } });
  return (await getPage(actor, id))!;
}

/**
 * The words a page takes off the site with it, for Publish to put back. What
 * was live if it was live; what it already kept if it was already off, so
 * taking an off page off again cannot lose them. Postgres reads every SET
 * expression against the row as it was, so this sees `published` before the
 * same statement nulls it.
 */
const keepWhatWasLive = () => sql`coalesce(${sitePages.published}, ${sitePages.lastPublished})`;

/**
 * Take a page off the public site. The text survives, so it can go back up.
 *
 * `publishedAt` is deliberately NOT cleared: it is the record that this page was
 * once live, and it is the only thing separating "taken offline" from "never
 * published".
 *
 * 🛑 THE PAGES UNDER IT COME OFF WITH IT, or the site would go on serving a
 * section through links whose hub answers 404. Each records that THIS page
 * took it off (`unpublishedWithPageId`), so publishing the section again puts
 * back exactly those and leaves alone a page somebody had already unpublished.
 *
 * 🛑 AND EACH KEEPS THE WORDS IT CAME OFF WITH (`lastPublished`), so Publish
 * puts it back as it was rather than with an edit nobody published.
 */
export async function unpublishPage(actor: Actor, id: string): Promise<PageDetail> {
  await assertPageAccess(actor, id, "write");
  const [existing] = await db.select().from(sitePages).where(eq(sitePages.id, id)).limit(1);
  if (!existing) throw new ServiceError("not_found", "That page no longer exists");
  // 🛑 NOT THE HOMEPAGE. Its layout is code and `/` always serves; this record
  // only holds its words (`ensureFieldPage`), so unpublishing it would take
  // nothing off the site and put the shipped copy in place of the Society's.
  if (isFieldPage(existing.slug)) throw new ServiceError("invalid", "The homepage is always on the site.");
  // 🛑 A PAGE IN THE TOP MENU UNPUBLISHES TOO, IN ONE ACT. Its entry keeps its
  // place and the header stops drawing it (`publicNav` drops a page that is off
  // the site), so Publish puts it back exactly where it was. The caches are
  // cleared below, or the header would link to a 404 for up to thirty seconds.
  // The pages under it that are ON the site: the ones this act changes. One
  // query and one rule, `pagesUnderPage`, which is also what the confirmation
  // listed by name before the press.
  const carried = await pagesUnderPage(id);
  const alsoOff = carried.filter((p) => p.published);
  await assertCarriesOnlyWhatItMay(actor, alsoOff, "Taking it off the site");
  const [row] = await db
    .update(sitePages)
    .set({ lastPublished: keepWhatWasLive(), published: null, unpublishedWithPageId: null, unpublishedWithSection: null, updatedAt: new Date(), updatedBy: actor?.id ?? null })
    .where(eq(sitePages.id, id))
    .returning();
  // 🛑 THE PAGES CARRIED OFF KEEP THEIR `updatedAt`. It is the editor's
  // conflict token (`saveDraft`), so moving it would make anybody with a child
  // page open lose their next save to "Somebody else has saved this page",
  // though nobody touched its words. Only a page's own words and its own
  // Publish or Unpublish move it; the same holds for a section and for putting
  // back.
  for (const child of alsoOff) {
    await db
      .update(sitePages)
      .set({ lastPublished: keepWhatWasLive(), published: null, unpublishedWithPageId: id, unpublishedWithSection: null })
      .where(eq(sitePages.id, child.id));
    await recordAudit({ actor, action: "website.page_unpublished", subjectLabel: `/${child.slug}`, detail: { pageId: child.id, withPage: `/${existing.slug}` } });
  }
  // The header, the footer and the section rails drop the link on the next
  // render rather than up to a TTL later: the page is gone, and a link to it is
  // a 404.
  invalidateLivePathsCache();
  invalidateNavCache();
  invalidateRailCache();
  invalidateFooterCache();
  await recordAudit({ actor, action: "website.page_unpublished", subjectLabel: `/${existing.slug}`, detail: { pageId: id } });
  return { ...toSummary(row!), draft: parsePageContent(row!.draft), published: null };
}

/**
 * Unpublish or publish the three code sections (Find a therapist, Events,
 * Journal): `keys` is the whole list that should be off, as the Pages screen
 * sends it.
 *
 * 🛑 THE PAGES FILED UNDER A SECTION COME OFF WITH IT. The switch takes the
 * section's own addresses off; a Society page filed under the Journal serves
 * at its own address (/about/publications/…, /for-contributors), so it has to
 * go too. Which pages go is `pageIdsUnderSection`, the rule the Pages screen
 * lists them by before the press.
 *
 * 🛑 AND PUBLISH PUTS BACK EXACTLY THOSE, the exactness `unpublishPage` gives a
 * page section. Each page taken off records the section's key
 * (`unpublishedWithSection`), so a page somebody had already unpublished on
 * its own is not taken by the act and is not put back by its undo. Each one
 * comes back with the words it came off with, not its draft: an edit saved and
 * never published stays a draft.
 *
 * The pages move first and the switch after, so a failure between the two is
 * mended by pressing the same button again: the pages already moved are
 * skipped, and the switch is written.
 */
export async function setSectionsOffline(actor: Actor, keys: AppSectionKey[]): Promise<AppSectionKey[]> {
  assertSection(actor, "website", "write");
  const before = await storedOfflineSections();
  const wanted = parseOfflineSections(serialiseOfflineSections(keys));
  const goingOff = wanted.filter((k) => !before.includes(k));
  const comingBack = before.filter((k) => !wanted.includes(k));
  const moved: { id: string; slug: string; section: AppSectionKey; off: boolean; back?: { content: SitePageContent; from: PublishFrom } }[] = [];
  if (goingOff.length || comingBack.length) {
    const entries = goingOff.length ? await navSubtree() : [];
    const now = new Date();
    await db.transaction(async (tx) => {
      for (const section of goingOff) {
        const ids = pageIdsUnderSection(entries, section);
        if (!ids.length) continue;
        // Only the pages ON the site: one already off stays unmarked, so the
        // section's Publish leaves it where somebody put it.
        const off = await tx
          .update(sitePages)
          .set({ lastPublished: keepWhatWasLive(), published: null, unpublishedWithSection: section, unpublishedWithPageId: null })
          .where(and(inArray(sitePages.id, ids), isNotNull(sitePages.published)))
          .returning({ id: sitePages.id, slug: sitePages.slug });
        moved.push(...off.map((p) => ({ ...p, section, off: true })));
      }
      for (const section of comingBack) {
        const carried = await tx
          .select({ id: sitePages.id, slug: sitePages.slug, draft: sitePages.draft, lastPublished: sitePages.lastPublished })
          .from(sitePages)
          .where(eq(sitePages.unpublishedWithSection, section));
        for (const page of await putBack(tx, carried, actor, now)) {
          moved.push({ id: page.id, slug: page.slug, section, off: false, back: { content: page.content, from: page.from } });
        }
      }
    });
  }
  const result = await setOfflineSections(actor, keys);
  if (moved.length) {
    // The header, the rails and the footer drop or restore the links on the
    // next render, not up to a TTL later, as for a page's own Unpublish.
    invalidateLivePathsCache();
    invalidateNavCache();
    invalidateRailCache();
    invalidateFooterCache();
    const label = await actorLabel(actor);
    for (const p of moved) {
      if (p.back?.from === "draft") await recordVersion(p.id, p.slug, p.back.content, actor, label);
      await recordAudit({
        actor,
        action: p.off ? "website.page_unpublished" : "website.page_published",
        subjectLabel: `/${p.slug}`,
        detail: { pageId: p.id, withSection: p.section, ...(p.back ? { from: p.back.from } : {}) },
      });
    }
  }
  return result;
}

export async function deletePage(actor: Actor, id: string): Promise<void> {
  assertSection(actor, "website", "write");
  const [existing] = await db.select({ slug: sitePages.slug, systemKey: sitePages.systemKey }).from(sitePages).where(eq(sitePages.id, id)).limit(1);
  if (!existing) throw new ServiceError("not_found", "That page no longer exists");
  await assertMayActOnJournalPage(actor, { id, slug: existing.slug }, "Deleting it");
  // 🛑 A PAGE WITH A SYSTEM KEY IS WHAT A ROLE'S HOME DEPENDS ON (lib/role-homes.ts):
  // deleting it and making another would not carry the key. Folders' rule
  // (`assertNotSystem`); nothing here ever sets or clears the key.
  if (existing.systemKey) throw new ServiceError("invalid", "This page can't be deleted.");
  // 🛑 NOT THE HOMEPAGE, which the editor offers no Delete for: `/` always
  // serves, and its words would go back to the shipped copy.
  if (isFieldPage(existing.slug)) throw new ServiceError("invalid", "The homepage can't be deleted.");
  // Deleting a page in the top menu would otherwise hit the FK's ON DELETE
  // RESTRICT and surface as a database error nobody could act on, and unlike an
  // unpublish there is no Publish to put it back.
  await assertNotInNav(id);
  // 🛑 AND THE SAME FK REACHES THE RAILS AND THE FOOTER. `site_nav_entries`
  // holds the whole navigation, `on delete restrict`, and the guard above
  // covers only the top menu: below level 0 an entry is dropped rather than
  // refused. So the entries come out first, in the same transaction as the
  // page, and the rail loses the link. A group whose hub page is deleted
  // becomes a heading rather than taking its children with it, the rule
  // `visibleNav` (SiteLayout.astro) follows for a hidden hub.
  await db.transaction(async (tx) => {
    await releasePageFromNav(tx, id, nameFromSlug(existing.slug));
    await tx.delete(sitePages).where(eq(sitePages.id, id));
  });
  invalidateLivePathsCache();
  await recordAudit({ actor, action: "website.page_deleted", subjectLabel: `/${existing.slug}`, detail: { pageId: id } });
}

/**
 * The record behind a page whose LAYOUT is code: the homepage and /about.
 * Created on demand, and deliberately NOT through `createPage` — that refuses a
 * reserved address, correctly, because an ordinary page there would never be seen.
 * Here the code route IS the page and the record only supplies its words.
 */
export async function ensureFieldPage(actor: Actor, slug: string, seed: { title: string; heading: string }): Promise<PageDetail> {
  assertSection(actor, "website", "write");
  const clean = normaliseSlug(slug);
  if (!isFieldPage(clean)) throw new ServiceError("invalid", `/${clean} is not a page whose words are fields`);

  const [existing] = await db.select().from(sitePages).where(eq(sitePages.slug, clean)).limit(1);
  if (existing) return (await getPage(actor, existing.id))!;

  const draft: SitePageContent = { title: seed.title, heading: seed.heading, description: "", body: "", fields: {} };
  const [row] = await db
    .insert(sitePages)
    .values({ slug: clean, draft, published: draft, publishedAt: new Date(), publishedBy: actor?.id ?? null, updatedBy: actor?.id ?? null })
    .returning();
  return { ...toSummary(row!), draft, published: draft };
}

/**
 * The named texts a code-laid-out page should render. No actor for the public
 * read; `draft` only for staff previewing, the same rule as everywhere else.
 *
 * Returns what is STORED. Callers put it through `fieldText`, which falls back
 * to the copy that shipped — so an unset or cleared field is never a hole.
 */
export async function getPageFields(slug: string): Promise<Record<string, string>> {
  const clean = normaliseSlug(slug);
  const [row] = await db.select({ published: sitePages.published }).from(sitePages).where(eq(sitePages.slug, clean)).limit(1);
  return row?.published ? (parsePageContent(row.published).fields ?? {}) : {};
}

/** The same, but the DRAFT — for staff previewing an unpublished edit. */
export async function getDraftPageFields(actor: Actor, slug: string): Promise<Record<string, string>> {
  if (!roleCanReadWebsite(actor)) return getPageFields(slug);
  const clean = normaliseSlug(slug);
  const [row] = await db.select({ draft: sitePages.draft }).from(sitePages).where(eq(sitePages.slug, clean)).limit(1);
  return row ? (parsePageContent(row.draft).fields ?? {}) : {};
}

/**
 * The public read. No actor: this is what an anonymous visitor gets, and it
 * reads `published` only, so an unpublished page is indistinguishable from one
 * that never existed.
 */
export async function getPublishedPage(slug: string): Promise<SitePageContent | null> {
  const clean = normaliseSlug(slug);
  if (!isValidSlug(clean)) return null;
  const [row] = await db.select({ published: sitePages.published }).from(sitePages).where(eq(sitePages.slug, clean)).limit(1);
  if (!row?.published) return null;
  return parsePageContent(row.published);
}

/**
 * The DRAFT, for preview. Staff-only, and gated on the Website section rather
 * than on "is staff": preview shows unpublished copy, which is the Society
 * thinking aloud.
 */
export async function getDraftPage(actor: Actor, slug: string): Promise<SitePageContent | null> {
  const clean = normaliseSlug(slug);
  const journals = isJournalPage(clean) && roleCan(actor, "journal", "read");
  if (!journals && roleCan(actor, "website", "read")) {
    // Website reads every draft.
  } else if (!journals) {
    if (!isValidSlug(clean)) {
      assertSection(actor, "website", "read");
      return null;
    }
    const [home] = await db.select({ systemKey: sitePages.systemKey, draft: sitePages.draft }).from(sitePages).where(eq(sitePages.slug, clean)).limit(1);
    if (!home || !isHomePage(actor, home)) assertSection(actor, "website", "read");
    return parsePageContent(home!.draft);
  }
  if (!isValidSlug(clean)) return null;
  const [row] = await db.select({ draft: sitePages.draft }).from(sitePages).where(eq(sitePages.slug, clean)).limit(1);
  return row ? parsePageContent(row.draft) : null;
}

/**
 * Published pages, for the sitemap. No actor: the sitemap is public, and it
 * lists only what a visitor can already reach.
 */
export async function listPublishedPageSlugs(): Promise<{ slug: string; publishedAt: Date | null }[]> {
  // `isNotNull` in the WHERE rather than pulling every snapshot to test one for
  // null: these columns hold whole pages, and the sitemap wants two fields.
  const rows = await db
    .select({ slug: sitePages.slug, publishedAt: sitePages.publishedAt })
    .from(sitePages)
    .where(isNotNull(sitePages.published))
    .orderBy(asc(sitePages.slug));
  return rows;
}

// ── What the chrome may link to ─────────────────────────────────────────────

// They live in services/site-addresses.ts, which a move in the menu reaches too.
export { invalidateLivePathsCache, livePagePaths };

/** Who to name on a version entry. Null actor (a script, a migration) is
 *  "System" rather than blank, so the history never has an unexplained gap. */
async function actorLabel(actor: Actor): Promise<string> {
  if (!actor?.id) return actor?.role ? `System (${actor.role})` : "System";
  const [who] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, actor.id)).limit(1);
  if (!who) return "A deleted account";
  return nameOf(who) || who.email;
}

export type PageVersion = { id: string; publishedBy: string | null; createdAt: string; isCurrent: boolean };

/** A page's published history, newest first. */
export async function listVersions(actor: Actor, pageId: string): Promise<PageVersion[]> {
  await assertPageAccess(actor, pageId, "read");
  const rows = await db
    .select({ id: sitePageVersions.id, label: sitePageVersions.publishedByLabel, createdAt: sitePageVersions.createdAt, content: sitePageVersions.content })
    .from(sitePageVersions)
    .where(eq(sitePageVersions.pageId, pageId))
    .orderBy(desc(sitePageVersions.createdAt));
  const [page] = await db.select({ published: sitePages.published }).from(sitePages).where(eq(sitePages.id, pageId)).limit(1);
  const live = page?.published ? JSON.stringify(parsePageContent(page.published)) : null;

  // ONE version is current: the most recent one whose content is what is live.
  // Matching content alone would mark every identical publish (press "Publish
  // now" twice, or publish, restore and publish again) and hide Restore on all
  // of them, since that button hides behind isCurrent.
  const currentIndex = live == null ? -1 : rows.findIndex((r) => JSON.stringify(parsePageContent(r.content)) === live);

  return rows.map((r, i) => ({
    id: r.id,
    publishedBy: r.label,
    createdAt: r.createdAt.toISOString(),
    // Marked rather than hidden: seeing which entry is the live one is how
    // somebody knows what they are restoring FROM.
    isCurrent: i === currentIndex,
  }));
}

/**
 * Put an old version back — into the DRAFT, not onto the live site. The editor
 * then sees what they are about to restore and publishes it deliberately, which
 * is the same rule as every other change in this section.
 */
export async function restoreVersion(actor: Actor, pageId: string, versionId: string): Promise<PageDetail> {
  await assertPageAccess(actor, pageId, "write");
  if (!isUuid(versionId)) throw new ServiceError("not_found", "That version no longer exists");
  const [version] = await db.select().from(sitePageVersions).where(eq(sitePageVersions.id, versionId)).limit(1);
  if (!version || version.pageId !== pageId) throw new ServiceError("not_found", "That version no longer exists");
  const content = sanitizeContent(parsePageContent(version.content));
  const [row] = await db
    .update(sitePages)
    .set({ draft: content, updatedAt: new Date(), updatedBy: actor?.id ?? null })
    .where(eq(sitePages.id, pageId))
    .returning();
  if (!row) throw new ServiceError("not_found", "That page no longer exists");
  // A draft change, so off the trail for a person (saveDraft) and on it for a key.
  if (actor?.viaKey) await recordAudit({ actor, action: "website.page_draft_changed", subjectLabel: `/${row.slug}`, detail: { pageId, restoredVersionId: versionId } });
  return { ...toSummary(row), draft: content, published: row.published ? parsePageContent(row.published) : null };
}

/**
 * Where a `pageLink` block points, right now: the target's current address and
 * its own heading. Resolved at RENDER time, which is the whole point — a page
 * that moves takes its inbound links with it, and one that is renamed renames
 * them. Unpublished targets return null and the block renders nothing rather
 * than a link into a 404.
 */
export async function resolvePageLinks(ids: string[]): Promise<Map<string, { slug: string; heading: string }>> {
  // A page's own stored HTML can carry a mistyped or stale id; a malformed one
  // must not take the PUBLIC page down with a 500.
  const clean = ids.filter(isUuid);
  if (!clean.length) return new Map();
  const rows = await db
    .select({ id: sitePages.id, slug: sitePages.slug, published: sitePages.published })
    .from(sitePages)
    .where(and(inArray(sitePages.id, clean), isNotNull(sitePages.published)));
  const out = new Map<string, { slug: string; heading: string }>();
  for (const row of rows) {
    if (!row.published) continue;
    out.set(row.id, { slug: row.slug, heading: parsePageContent(row.published).heading });
  }
  return out;
}

/**
 * Page addresses whose text links to this page — inline, by id. Shown before a
 * page is deleted or taken offline, because those links stop working and
 * nothing else would say so.
 */
export async function pagesLinkingTo(actor: Actor, pageId: string): Promise<string[]> {
  await assertPageAccess(actor, pageId, "read");
  // 🛑 A CALLER WITHOUT WEBSITE (the Journal admin on a journal page) learns
  // only what the public site shows: the published pages, by their published
  // words. A draft's address and words are Website's.
  return linkingPages(pageId, roleCan(actor, "website", "read") ? "drafts too" : "published only");
}

/** The addresses of the pages whose words link to this one. NO ACTOR, like
 *  `pagesUnderPage`: `pagesLinkingTo` and a held change's card read it. */
export async function linkingPages(pageId: string, reach: "drafts too" | "published only" = "drafts too"): Promise<string[]> {
  const rows = await db.select({ id: sitePages.id, slug: sitePages.slug, draft: sitePages.draft, published: sitePages.published }).from(sitePages);
  const marker = `data-page-id="${pageId}"`;
  return rows
    .filter((r) => r.id !== pageId)
    .filter((r) =>
      (reach === "published only" ? [r.published] : [r.draft, r.published])
        .filter(Boolean)
        .some((c) => parsePageContent(c).body.includes(marker)),
    )
    .map((r) => `/${r.slug}`);
}

/** Pages an internal link can point at: the published ones. */
export async function listLinkablePages(actor: Actor): Promise<{ id: string; heading: string; slug: string }[]> {
  if (!circularScoped(actor, "write")) assertSection(actor, "website", "read");
  return linkablePages();
}

/** The same list for the link picker of a journal page: a Journal admin holds no Website access. */
export async function listLinkablePagesForJournal(actor: Actor): Promise<{ id: string; heading: string; slug: string }[]> {
  assertSection(actor, "journal", "write");
  return linkablePages();
}

async function linkablePages(): Promise<{ id: string; heading: string; slug: string }[]> {
  const rows = await db
    .select({ id: sitePages.id, slug: sitePages.slug, published: sitePages.published })
    .from(sitePages)
    .where(isNotNull(sitePages.published))
    .orderBy(asc(sitePages.slug));
  return rows.map((r) => ({ id: r.id, heading: parsePageContent(r.published!).heading, slug: r.slug }));
}

/** The addresses that forward to this page, newest first. */
export async function listRedirects(actor: Actor, pageId: string): Promise<{ id: string; fromSlug: string; createdAt: string }[]> {
  assertSection(actor, "website", "read");
  const rows = await db
    .select()
    .from(sitePageRedirects)
    .where(eq(sitePageRedirects.pageId, pageId))
    .orderBy(desc(sitePageRedirects.createdAt));
  return rows.map((r) => ({ id: r.id, fromSlug: r.fromSlug, createdAt: r.createdAt.toISOString() }));
}

/**
 * Every old address on the site, newest first, with where it goes.
 *
 * The per-page list answers "what was THIS page called". This answers the
 * question the Society actually asks, the other way round: somebody has a
 * link, or a printed leaflet, and wants to know whether it still works. That
 * question has no page to start from.
 *
 * `live` is the honest bit. `redirectTargetFor` refuses to forward to an
 * unpublished page (a redirect to a draft sends a visitor to a 404 by a
 * longer route), so an old address pointing at a draft is a dead link, and
 * the list says so.
 */
export async function listAllRedirects(
  actor: Actor,
): Promise<{ id: string; fromSlug: string; pageId: string; heading: string; toSlug: string; live: boolean; createdAt: string }[]> {
  assertSection(actor, "website", "read");
  const rows = await db
    .select({
      id: sitePageRedirects.id,
      fromSlug: sitePageRedirects.fromSlug,
      createdAt: sitePageRedirects.createdAt,
      pageId: sitePages.id,
      toSlug: sitePages.slug,
      // The heading lives INSIDE the content json — site_pages has no heading
      // column. `published` is that json, not a boolean: NULL means the page
      // has never been on the site.
      draft: sitePages.draft,
      published: sitePages.published,
    })
    .from(sitePageRedirects)
    .innerJoin(sitePages, eq(sitePages.id, sitePageRedirects.pageId))
    .orderBy(desc(sitePageRedirects.createdAt));
  return rows.map((r) => ({
    id: r.id,
    fromSlug: r.fromSlug,
    pageId: r.pageId,
    heading: parsePageContent(r.draft).heading,
    toSlug: r.toSlug,
    live: r.published != null,
    createdAt: r.createdAt.toISOString(),
  }));
}

/**
 * Stop forwarding an old address. Deliberately available: a redirect kept
 * forever holds an address hostage, and the Society may want the old one back
 * for something else. Removing it is a decision, so it is an explicit action
 * rather than a side effect.
 */
export async function deleteRedirect(actor: Actor, pageId: string, redirectId: string): Promise<void> {
  assertSection(actor, "website", "write");
  const [row] = await db.select().from(sitePageRedirects).where(eq(sitePageRedirects.id, redirectId)).limit(1);
  if (!row || row.pageId !== pageId) throw new ServiceError("not_found", "That redirect no longer exists");
  await db.delete(sitePageRedirects).where(eq(sitePageRedirects.id, redirectId));
  await recordAudit({ actor, action: "website.redirect_deleted", subjectLabel: `/${row.fromSlug}`, detail: { pageId, redirectId } });
}

/**
 * Where an old address should send somebody: the page's CURRENT address, or
 * null. Only forwards to a page that is actually on the site — redirecting to
 * a draft would send a visitor to a 404 by a longer route.
 */
export async function redirectTargetFor(slug: string): Promise<string | null> {
  const clean = normaliseSlug(slug);
  if (!clean) return null;
  const [row] = await db
    .select({ target: sitePages.slug, published: sitePages.published })
    .from(sitePageRedirects)
    .innerJoin(sitePages, eq(sitePages.id, sitePageRedirects.pageId))
    .where(eq(sitePageRedirects.fromSlug, clean))
    .limit(1);
  return row?.published ? row.target : null;
}

/**
 * What a public address serves, if it is an editable page's: the page (the
 * draft, for a preview somebody who can read the Website section asked for),
 * or where an old address now forwards, or null.
 *
 * One function for the two routes that draw a page — the catch-all, and the
 * article route when no article holds `/journal/<one part>` — so the preview
 * rule and the redirect rule cannot differ between them.
 */
export async function editablePageFor(
  actor: Actor,
  slug: string,
  wantsPreview: boolean,
): Promise<{ page: SitePageContent; preview: boolean; redirect?: undefined } | { redirect: string; page?: undefined } | null> {
  // Preview shows the DRAFT — unpublished copy, which is the Society thinking
  // aloud, so it is gated on the Website section rather than on "is staff".
  const preview = wantsPreview && roleCanReadWebsite(actor);
  const page = preview ? await getDraftPage(actor, slug) : await getPublishedPage(slug);
  if (page) return { page, preview };
  const target = await redirectTargetFor(slug);
  return target ? { redirect: target } : null;
}

/** Whether this actor may see unpublished copy. Kept here so the two preview
 *  paths — body and fields — cannot answer it differently. */
const roleCanReadWebsite = (actor: Actor): boolean => roleCan(actor, "website", "read");

/** The page imported from a WordPress post, by that post's id (the noticeboard
 *  back-import's key), and who last saved it (null when only the import has). */
export async function findPageByWpPostId(wpPostId: number): Promise<{ id: string; slug: string; updatedBy: string | null } | null> {
  const [row] = await db.select({ id: sitePages.id, slug: sitePages.slug, updatedBy: sitePages.updatedBy }).from(sitePages).where(eq(sitePages.wpPostId, wpPostId)).limit(1);
  return row ?? null;
}

/** Does a page already hold this address? */
export async function pageSlugTaken(slug: string): Promise<boolean> {
  const [row] = await db.select({ id: sitePages.id }).from(sitePages).where(eq(sitePages.slug, slug)).limit(1);
  return !!row;
}
