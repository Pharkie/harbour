import { and, eq, inArray, isNotNull } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { journalArticles, sitePageRedirects, sitePages } from "../db/schema/index.js";
import type { AddressChange } from "../lib/page-address.js";
import { pageMenuName, isRequiredFooterPage } from "../lib/site-nav.js";
import { isUuid, isValidSlug, parsePageContent } from "../lib/site-blocks.js";
import { roleCan } from "../lib/capabilities.js";
import { isJournalPage, reservedAddressRefusal, sharedSlugOf } from "../lib/site-routes.js";
import { recordAudit } from "./audit.js";
import { sectionRefusal, ServiceError, type Actor } from "./authz.js";

// Where a page may live, and what changes when it moves. Shared by the page's
// own "Change" (`movePage` in site-pages.ts) and by Move to… in the menu tree
// (`moveNavEntry` in site-nav.ts), which is why it is a module of its own: both
// of those import it, and neither can import the other.
//
// The rule for WHERE is `lib/page-address.ts`. This is the database half: may
// the page have that address, and writing it with the redirect.

/**
 * Refuse an address a page cannot have.
 *
 * `exceptIds` are pages whose own addresses are moving in the same act, so one
 * page taking another's old address is not a clash.
 */
export async function assertAddressFree(slug: string, exceptIds: readonly string[] = []): Promise<void> {
  if (!isValidSlug(slug)) {
    throw new ServiceError("invalid", "A page address can use lower-case letters, numbers and hyphens, with / between parts");
  }
  // A code route ALWAYS wins: Astro gives a real .astro file priority over the
  // catch-all, so a page saved at a developer page's address would simply never
  // appear. Refusing here is the difference between "you can't use that
  // address" and an editor's afternoon disappearing into a page that saves
  // fine and cannot be seen.
  //
  // An address the code FORWARDS is taken the same way — the redirect answers
  // first — and the sentence says where it goes rather than "developer page".
  const reserved = reservedAddressRefusal(slug);
  if (reserved) throw new ServiceError("invalid", reserved);
  // 🛑 AN ARTICLE WINS `/journal/<one part>`, because the article route looks
  // for one first (lib/site-routes.ts, SHARED_PREFIXES). A page there would save
  // and never be seen. The trigger under `site_pages` says the same thing to
  // anything that writes the table without coming through here.
  const article = sharedSlugOf(slug);
  if (article) {
    const [held] = await db.select({ id: journalArticles.id }).from(journalArticles).where(eq(journalArticles.slug, article)).limit(1);
    if (held) throw new ServiceError("invalid", `/${slug} is a journal article's address`);
  }
  const [clash] = await db.select({ id: sitePages.id }).from(sitePages).where(eq(sitePages.slug, slug)).limit(1);
  if (clash && !exceptIds.includes(clash.id)) throw new ServiceError("invalid", `A page already exists at /${slug}`);
}

/** Where an old address forwards, as `/to`, or null. */
async function forwardOf(slug: string, exceptIds: readonly string[]): Promise<string | null> {
  const [row] = await db
    .select({ to: sitePages.slug, pageId: sitePageRedirects.pageId })
    .from(sitePageRedirects)
    .innerJoin(sitePages, eq(sitePages.id, sitePageRedirects.pageId))
    .where(eq(sitePageRedirects.fromSlug, slug))
    .limit(1);
  return row && !exceptIds.includes(row.pageId) ? row.to : null;
}

/**
 * Refuse an act on one of the journal's own pages by someone who may not change
 * them (`assertPageAccess`), so a Website editor cannot take one out of the
 * Journal's reach or off the site with the page above it. The refusal names the
 * page and both accesses these acts take; a key is told the permission it lacks.
 * `act` starts the second sentence ("Moving it").
 */
export async function assertMayActOnJournalPage(actor: Actor, page: { id: string; slug: string }, act: string): Promise<void> {
  if (!isJournalPage(page.slug) || roleCan(actor, "journal", "write")) return;
  if (actor?.viaKey) throw sectionRefusal(actor, "journal", "write");
  const [row] = isUuid(page.id) ? await db.select({ draft: sitePages.draft, published: sitePages.published }).from(sitePages).where(eq(sitePages.id, page.id)).limit(1) : [];
  const words = row ? parsePageContent(row.published ?? row.draft) : null;
  throw new ServiceError("forbidden", `${pageMenuName(words?.title, words?.heading, page.slug)} is one of the journal's own pages. ${act} needs Journal access as well as Website access.`);
}

/**
 * 🛑 A KEY NEVER TAKES AN ADDRESS THAT FORWARDS. Taking it stops the forward
 * (`writeAddresses`, `createPage`), and a draft there answers "not found", so a
 * key's draft or move would change what the site does. A person may: it is on
 * the trail as "Stopped an old address forwarding".
 */
export async function assertKeyKeepsForward(actor: Actor, slug: string, exceptIds: readonly string[] = []): Promise<void> {
  if (!actor?.viaKey) return;
  const to = await forwardOf(slug, exceptIds);
  if (to) throw new ServiceError("invalid", `/${slug} forwards to /${to}. Choose another address, or stop it forwarding in Harbour first.`);
}

/** Refuse a whole plan before any of it is written: each new address free, and
 *  no two pages sent to the same one. */
export async function assertAddressesFree(changes: readonly AddressChange[], actor: Actor = null): Promise<void> {
  const moving = changes.map((c) => c.pageId);
  const seen = new Set<string>();
  for (const c of changes) {
    // 🛑 PRIVACY AND TERMS KEEP THEIR ADDRESSES. Their protection is keyed on the
    // address (`FOOTER_REQUIRED_PAGES`): the join wizard's footer, the phone
    // footer and the footer's refusals all find them by it, so a move would
    // silently lift all three. Checked here because every act that changes an
    // address (Change, Move to…, Add to menu…) checks its plan here first.
    await assertMayActOnJournalPage(actor, { id: c.pageId, slug: c.from }, "Moving it");
    if (isRequiredFooterPage(c.from)) throw new ServiceError("invalid", `/${c.from} keeps its address: every page's footer links to it.`);
    if (seen.has(c.to)) throw new ServiceError("invalid", `Two pages would both be at /${c.to}`);
    seen.add(c.to);
    await assertAddressFree(c.to, moving);
    await assertKeyKeepsForward(actor, c.to, moving);
  }
}

/**
 * Give each page its new address, and forward each old one.
 *
 * 🛑 IN THE CALLER'S TRANSACTION, so the tree and the addresses move together
 * or neither does: never a page filed under the Journal at an About address.
 *
 * 🛑 TWO PASSES. A page may take an address another page in the same move is
 * leaving, and `site_pages_slug_idx` is checked row by row, so every page steps
 * aside to a placeholder first.
 *
 * A page that has never been published leaves no redirect: nothing outside
 * Harbour has seen its address, and a redirect from an address that never
 * served anything is clutter holding a slug hostage (`movePage`'s rule).
 * Redirects that already pointed at a page keep pointing at it, by id, so an
 * address two moves old still arrives.
 */
export async function writeAddresses(tx: DbOrTx, changes: readonly AddressChange[]): Promise<DroppedForward[]> {
  if (!changes.length) return [];
  for (const c of changes) {
    await tx.update(sitePages).set({ slug: `~moving/${c.pageId}` }).where(eq(sitePages.id, c.pageId));
  }
  for (const c of changes) {
    await tx.update(sitePages).set({ slug: c.to }).where(eq(sitePages.id, c.pageId));
  }
  const published = new Set(
    (
      await tx
        .select({ id: sitePages.id })
        .from(sitePages)
        .where(and(inArray(sitePages.id, changes.map((c) => c.pageId)), isNotNull(sitePages.publishedAt)))
    ).map((r) => r.id),
  );
  for (const c of changes) {
    if (!published.has(c.pageId)) continue;
    await tx
      .insert(sitePageRedirects)
      .values({ fromSlug: c.from, pageId: c.pageId })
      // A page can be moved A → B → A → C, and the last move must win.
      .onConflictDoUpdate({ target: sitePageRedirects.fromSlug, set: { pageId: c.pageId, createdAt: new Date() } });
  }
  // A page now AT an address drops any redirect that pointed away from it:
  // the catch-all finds the page first, so the redirect was dead and would go
  // on being listed as working (`claimSlug`). One that pointed at ANOTHER page
  // was forwarding visitors there, so it is returned for the trail.
  const dropped = await tx
    .delete(sitePageRedirects)
    .where(inArray(sitePageRedirects.fromSlug, changes.map((c) => c.to)))
    .returning({ id: sitePageRedirects.id, fromSlug: sitePageRedirects.fromSlug, pageId: sitePageRedirects.pageId });
  const landed = new Map(changes.map((c) => [c.to, c.pageId]));
  return dropped.filter((r) => landed.get(r.fromSlug) !== r.pageId);
}

/** A redirect a page's new address stopped (`writeAddresses`, `createPage`). */
export type DroppedForward = { id: string; fromSlug: string; pageId: string };

/** "Stopped an old address forwarding", for each forward an address took. */
export async function auditDroppedForwards(actor: Actor, dropped: readonly DroppedForward[]): Promise<void> {
  for (const r of dropped) {
    await recordAudit({ actor, action: "website.redirect_deleted", subjectLabel: `/${r.fromSlug}`, detail: { pageId: r.pageId, redirectId: r.id } });
  }
}

/** One audit entry per page that moved, in the shape `movePage` has always
 *  written, and one per forward the move stopped. */
export async function auditAddresses(actor: Actor, changes: readonly AddressChange[], dropped: readonly DroppedForward[] = []): Promise<void> {
  for (const c of changes) {
    await recordAudit({ actor, action: "website.page_moved", subjectLabel: `/${c.from} → /${c.to}`, detail: { pageId: c.pageId } });
  }
  await auditDroppedForwards(actor, dropped);
}

// ── What the chrome may link to ─────────────────────────────────────────────
//
// Here rather than in site-pages.ts because a move in the tree changes it too,
// and site-nav.ts cannot import site-pages.ts. site-pages.ts re-exports both.

let livePathsCache: { paths: Set<string>; at: number } | null = null;
const LIVE_PATHS_TTL_MS = 30_000;

export function invalidateLivePathsCache(): void {
  livePathsCache = null;
}

/**
 * The addresses an editable page is LIVE at, for the footer and the section
 * rails, which ask before they render a link (`chromeLinkIsLive`).
 *
 * 🛑 NO ACTOR, CACHED, AND FAILS OPEN, the three properties `publicNav` and
 * `offlineSections` have, for the same reason: this runs on every request an
 * anonymous visitor makes. `null` means "could not tell", and the caller then
 * renders the link rather than hiding it, because a database blip taking the
 * Society's navigation off its own website is far worse than one stale link.
 *
 * An EMPTY table is a failure too, not an answer. A database restored from
 * before the content import would otherwise report every page hidden and serve
 * a rail with nothing in it.
 */
export async function livePagePaths(): Promise<Set<string> | null> {
  // No caching under vitest: integration tests publish and unpublish directly,
  // and a TTL there serves the previous test's site (the rule publicNav follows).
  if (!process.env.VITEST && livePathsCache && Date.now() - livePathsCache.at < LIVE_PATHS_TTL_MS) return livePathsCache.paths;
  try {
    const rows = await db.select({ slug: sitePages.slug }).from(sitePages).where(isNotNull(sitePages.published));
    if (!rows.length) return null;
    const paths = new Set(rows.map((r) => r.slug));
    if (!process.env.VITEST) livePathsCache = { paths, at: Date.now() };
    return paths;
  } catch (e) {
    console.error("[site-pages] could not read which pages are live; leaving the chrome as it is:", e);
    return null;
  }
}
