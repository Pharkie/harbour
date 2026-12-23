
import { eq, inArray, isNotNull, and } from "drizzle-orm";

import { db } from "../db/client.js";
import { sitePageRedirects, sitePages } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import type { AddressChange } from "../lib/page-address.js";
import { hasUnpublishedChanges, isUuid, normaliseSlug, parseFields, parsePageContent, type SitePageContent } from "../lib/site-blocks.js";
import { fieldsOf, fieldText, isFieldPage } from "../lib/site-fields.js";
import { pageIdsUnderSection } from "../lib/site-nav.js";
import { APP_SECTION_KEYS_HERE, sectionInfo, type AppSectionKey } from "../lib/site-sections.js";
import { assertNoNewLookalikes, assertShown, assertVisible, pageInHarbour } from "./agent-changes.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";

// PHASE 3a: THE WEBSITE'S HELD WRITES THROUGH A KEY (services/mcp-website.ts,
// services/agent-website-holds.ts). A page's address, taking it off the site,
// deleting it, stopping an old address forwarding, the file library where
// the website shows it, the homepage's named fields, and a section or the
// whole site offline and back. Each runs the Website screens' own service
// (services/site-pages.ts, services/site-media.ts) behind Website at Edit,
// their gate; each pre-hold check refuses what the act would refuse, and each
// card is read from Harbour's own records, bound to a snapshot of them.
//
// 🛑 A PAGE IS NAMED BY ITS ADDRESS, never its heading: a draft's words are a
// key's to write (`update_page_draft`), so the owner reads only Harbour's.

const NO_PAGE = "That page no longer exists";
const MOST_ADDRESSES = 20;

const at = (slug: string): string => `/${slug}`;

async function pageRow(id: string) {
  if (!isUuid(id)) return null;
  const [row] = await db.select().from(sitePages).where(eq(sitePages.id, id)).limit(1);
  return row ?? null;
}

async function pageOrRefuse(actor: Actor, id: string) {
  assertSection(actor, "website", "write");
  const row = await pageRow(id);
  if (!row) throw new ServiceError("not_found", NO_PAGE);
  return row;
}

// ── A page's address ─────────────────────────────────────────────────────────

const parentOf = (slug: string): string => (slug.includes("/") ? slug.slice(0, slug.lastIndexOf("/")) : "");

/** May `actor` move this page to `address`? As the editor's Change: only the
 *  last part of the address, so a page never leaves its section by accident
 *  (moving it there is the menu's), and every refusal `movePage` makes. */
export async function assertPageMove(actor: Actor, id: string, body: Record<string, unknown>): Promise<{ to: string; changes: AddressChange[] }> {
  const row = await pageOrRefuse(actor, id);
  if (isFieldPage(row.slug)) throw new ServiceError("invalid", "The homepage stays at its address.");
  const to = typeof body.address === "string" ? normaliseSlug(body.address) : "";
  if (!to) throw new ServiceError("invalid", "Give the page's new address");
  if (to === row.slug) throw new ServiceError("invalid", `/${to} is the page's address now.`);
  const parent = parentOf(row.slug);
  if (parentOf(to) !== parent) {
    throw new ServiceError("invalid", `Only the last part of the address changes, as in the page's editor${parent ? `: /${parent}/…` : ""}. A page moves to another section with move_menu_item.`);
  }
  const { planPageMove } = await import("./site-pages.js");
  const { assertAddressesFree } = await import("./site-addresses.js");
  const changes = await planPageMove(id, to);
  if (changes.length > MOST_ADDRESSES) throw new ServiceError("invalid", `That changes the addresses of ${changes.length} pages, too many to show its owner. Change it in Harbour: ${pageInHarbour(id)}`);
  await assertAddressesFree(changes, actor);
  return { to, changes };
}

/** Move it, as the owner allowed (`movePage`, the editor's Change). */
export async function movePageForKey(actor: Actor, id: string, body: Record<string, unknown>): Promise<{ id: string; address: string; addresses: { from: string; to: string }[] }> {
  const { to, changes } = await assertPageMove(actor, id, body);
  const { movePage } = await import("./site-pages.js");
  const page = await movePage(actor, id, to);
  return { id: page.id, address: at(page.slug), addresses: changes.map((c) => ({ from: at(c.from), to: at(c.to) })) };
}

// ── Taking a page off the site ───────────────────────────────────────────────

/** May `actor` take this page off the site? It must be on it, and not the
 *  homepage (`unpublishPage` refuses that too). */
export async function assertPageUnpublish(actor: Actor, id: string): Promise<void> {
  // Website at Edit, or Journal for the journal's own pages (`assertPageAccess`).
  const { assertPageAccess } = await import("./site-pages.js");
  await assertPageAccess(actor, id, "write");
  const row = await pageRow(id);
  if (!row) throw new ServiceError("not_found", NO_PAGE);
  if (isFieldPage(row.slug)) throw new ServiceError("invalid", "The homepage is always on the site.");
  if (!row.published) throw new ServiceError("invalid", "That page is not on the site.");
  const { assertCarriesOnlyWhatItMay, pagesUnderPage } = await import("./site-pages.js");
  await assertCarriesOnlyWhatItMay(actor, (await pagesUnderPage(id)).filter((p) => p.published), "Taking it off the site");
}

/** Take it off, as the owner allowed (`unpublishPage`). */
export async function unpublishPageForKey(actor: Actor, id: string): Promise<{ id: string; address: string; also_off: string[] }> {
  await assertPageUnpublish(actor, id);
  const { pagesUnderPage, unpublishPage } = await import("./site-pages.js");
  const alsoOff = (await pagesUnderPage(id)).filter((p) => p.published).map((p) => at(p.slug));
  const page = await unpublishPage(actor, id);
  return { id: page.id, address: at(page.slug), also_off: alsoOff };
}

// ── Deleting a page ──────────────────────────────────────────────────────────

/** May `actor` delete this page? Not the homepage, and not a page in the top
 *  menu (`deletePage`'s own refusals). */
export async function assertPageDelete(actor: Actor, id: string): Promise<void> {
  const row = await pageOrRefuse(actor, id);
  const { assertMayActOnJournalPage } = await import("./site-addresses.js");
  await assertMayActOnJournalPage(actor, row, "Deleting it");
  if (isFieldPage(row.slug)) throw new ServiceError("invalid", "The homepage can't be deleted.");
  const { assertNotInNav } = await import("./site-nav.js");
  await assertNotInNav(id);
}

/** Delete it, as the owner allowed (`deletePage`). */
export async function deletePageForKey(actor: Actor, id: string): Promise<{ address: string }> {
  await assertPageDelete(actor, id);
  const row = (await pageRow(id))!;
  const { deletePage } = await import("./site-pages.js");
  await deletePage(actor, id);
  return { address: at(row.slug) };
}

// ── Stopping an old address forwarding ───────────────────────────────────────

async function redirectRow(id: string) {
  if (!isUuid(id)) return null;
  const [r] = await db
    .select({ id: sitePageRedirects.id, fromSlug: sitePageRedirects.fromSlug, pageId: sitePageRedirects.pageId, toSlug: sitePages.slug, published: sitePages.published })
    .from(sitePageRedirects)
    .innerJoin(sitePages, eq(sitePages.id, sitePageRedirects.pageId))
    .where(eq(sitePageRedirects.id, id))
    .limit(1);
  return r ?? null;
}

/** May `actor` stop it? Website at Edit, and the redirect still there. */
export async function assertRedirectStop(actor: Actor, id: string): Promise<{ pageId: string; from: string }> {
  assertSection(actor, "website", "write");
  const r = await redirectRow(id);
  if (!r) throw new ServiceError("not_found", "No such old address. Read them again with website_redirects.");
  return { pageId: r.pageId, from: r.fromSlug };
}

/** Stop it, as the owner allowed (`deleteRedirect`). */
export async function stopRedirectForKey(actor: Actor, id: string): Promise<{ from: string }> {
  const { pageId, from } = await assertRedirectStop(actor, id);
  const { deleteRedirect } = await import("./site-pages.js");
  await deleteRedirect(actor, pageId, id);
  return { from: at(from) };
}

// ── The file library where the website shows it ──────────────────────────────

export const FILES_LINK = (): string => `${baseUrl()}/admin/website/files`;
export const ORGANISE_ACTS = ["change_file", "move_files", "create_folder", "change_folder", "restore_file"] as const;
export type OrganiseArgs = {
  act: (typeof ORGANISE_ACTS)[number];
  file_id?: string;
  file_ids?: string[];
  folder_id?: string;
  name?: string;
  description?: string;
  year?: number | null;
  cover_id?: string | null;
  into?: string | null;
  order?: "up" | "down";
};

const need = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new ServiceError("invalid", `Give ${what}`);
  return value;
};

/** The library, and where each folder reaches: whether its files are members
 *  only (set on it or a folder above) and the pages whose document lists show
 *  it (a list shows its folder and every folder under it, their names as
 *  headings). Read after the caller's own check (`libraryWithLists`). */
export async function fileLibrary() {
  const { libraryWithLists } = await import("./site-media.js");
  const { folders, files, folderLists } = await libraryWithLists();
  const byId = new Map(folders.map((f) => [f.id, f]));
  const reach = (folderId: string | null, move?: { id: string; to: string | null }): { membersOnly: boolean; pages: string[] } => {
    let membersOnly = false;
    const pages = new Set<string>();
    const seen = new Set<string>();
    for (let a = folderId; a && !seen.has(a); a = move?.id === a ? move.to : (byId.get(a)?.parentId ?? null)) {
      seen.add(a);
      const f = byId.get(a);
      if (!f) break;
      if (f.membersOnly) membersOnly = true;
      for (const p of folderLists[a] ?? []) pages.add(p);
    }
    return { membersOnly, pages: [...pages].sort() };
  };
  const inside = (folderId: string | null, root: string): boolean => {
    for (let a = folderId, seen = new Set<string>(); a && !seen.has(a); a = byId.get(a)?.parentId ?? null) {
      if (a === root) return true;
      seen.add(a);
    }
    return false;
  };
  const folderOrRefuse = (id: string) => {
    const f = byId.get(id);
    if (!f) throw new ServiceError("not_found", "That folder no longer exists");
    return f;
  };
  const fileOrRefuse = (id: string) => {
    const f = files.find((x) => x.id === id);
    if (!f) throw new ServiceError("not_found", "That file no longer exists");
    return f;
  };
  return { folders, files, folderLists, byId, reach, inside, folderOrRefuse, fileOrRefuse };
}
export type FileLibrary = Awaited<ReturnType<typeof fileLibrary>>;

/**
 * 🛑 WHO MAY OPEN A FILE IS NOT CHANGED HERE: a move that would make a file
 * members only, or open one to everyone, is refused: members-only access is
 * `folder_access` (services/agent-website-files.ts), held. Every other
 * refusal the Files screen's service makes is its own; these are the
 * arguments each act needs. The call, its hold's check and its dry run all
 * make these checks.
 */
export function organiseCheck(lib: FileLibrary, a: OrganiseArgs): void {
  if (a.into) lib.folderOrRefuse(a.into);
  const keepsAccess = (files: FileLibrary["files"], move?: { id: string; to: string | null }) => {
    const changes = files.some((f) => lib.reach(f.folderId).membersOnly !== (move ? lib.reach(f.folderId, move) : lib.reach(a.into ?? null)).membersOnly);
    const folders = move ? lib.folders.some((f) => lib.inside(f.id, move.id) && lib.reach(f.id).membersOnly !== lib.reach(f.id, move).membersOnly) : false;
    if (changes || folders) throw new ServiceError("invalid", `That move would change who may open files, so it is made in Harbour: ${FILES_LINK()}`);
  };
  if (a.act === "change_file") {
    const file = lib.fileOrRefuse(need(a.file_id, "the file_id"));
    if (a.name !== undefined) assertVisible("name", file.title ?? "", a.name);
    if (a.description !== undefined) assertVisible("description", file.alt ?? "", a.description);
    if (a.into !== undefined) keepsAccess([file]);
  } else if (a.act === "move_files") {
    keepsAccess([...new Set(need(a.file_ids, "the file_ids"))].map(lib.fileOrRefuse));
  } else if (a.act === "create_folder") {
    assertVisible("folder's name", "", need(a.name, "the folder's name"));
  } else if (a.act === "restore_file") {
    // Out of the bin, back where it was (services/site-file-bin.ts checks the rest).
    need(a.file_id, "the file_id");
  } else {
    const folder = lib.folderOrRefuse(need(a.folder_id, "the folder_id"));
    if (a.name === undefined && a.into === undefined && a.order === undefined) throw new ServiceError("invalid", "Nothing to change");
    if (a.name !== undefined) assertVisible("folder's name", folder.name, a.name);
    if (a.into !== undefined) keepsAccess(lib.files.filter((f) => lib.inside(f.folderId, folder.id)), { id: folder.id, to: a.into });
  }
}

/** The held call's pre-hold check: Website at Edit, then `organiseCheck`. */
export async function assertOrganise(actor: Actor, body: Record<string, unknown>): Promise<void> {
  assertSection(actor, "website", "write");
  organiseCheck(await fileLibrary(), body as OrganiseArgs);
}

// ── The pages made of named fields: the homepage ─────────────────────────────

/** A named field as the owner reads it: “Headline” field. */
const fieldName = (slug: string, key: string): string => `“${fieldsOf(slug).find((f) => f.key === key)?.label ?? key}” field`;

type NamedPlan = { row: typeof sitePages.$inferSelect; live: SitePageContent; next: SitePageContent; changed: string[] };

/**
 * May `actor` change these named fields of a page on the site, as asked? As
 * the page editor's form for a page whose layout is code: Website at Edit, a
 * page made of named fields (`FIELD_PAGES`), only the fields it has, each as
 * it should read in full, an empty one going back to the site's own wording.
 * A change saved in Harbour and not yet published is refused, as
 * `change_live_page` refuses it: a key's change publishes, and would publish
 * that too.
 */
export async function assertNamedPageChange(actor: Actor, id: string, body: Record<string, unknown>): Promise<NamedPlan> {
  const row = await pageOrRefuse(actor, id);
  if (!isFieldPage(row.slug)) throw new ServiceError("invalid", "This page's words are not named fields: change it with change_live_page.");
  if (!row.published) throw new ServiceError("invalid", `This page is not on the site. Change it in Harbour: ${pageInHarbour(id)}`);
  const live = parsePageContent(row.published);
  if (hasUnpublishedChanges(parsePageContent(row.draft), live)) {
    throw new ServiceError("invalid", `This page has changes saved in Harbour and not yet published, so it can't be changed with an API key. Change it in Harbour: ${pageInHarbour(id)}`);
  }
  const asked = body.fields;
  if (!asked || typeof asked !== "object" || Array.isArray(asked)) throw new ServiceError("invalid", "Give the fields to change");
  const known = fieldsOf(row.slug).map((f) => f.key);
  const stored = live.fields ?? {};
  const wanted: Record<string, string> = { ...stored };
  for (const [key, value] of Object.entries(asked as Record<string, unknown>)) {
    if (!known.includes(key)) throw new ServiceError("invalid", `This page has no field called ${key}. Its fields: ${known.join(", ")}.`);
    if (typeof value !== "string") throw new ServiceError("invalid", `Give the ${key} field as text`);
    wanted[key] = value;
  }
  const fields = parseFields(wanted);
  const changed = known.filter((k) => (fields[k] ?? "") !== (stored[k] ?? ""));
  if (changed.length === 0) throw new ServiceError("invalid", "Name at least one field to change, different from what it says now.");
  for (const k of changed) {
    assertVisible(fieldName(row.slug, k), stored[k] ?? "", fields[k] ?? "");
    assertShown(fieldName(row.slug, k), fieldText(row.slug, stored, k), fieldText(row.slug, fields, k), `change it in Harbour: ${pageInHarbour(id)}`);
    assertNoNewLookalikes(fieldName(row.slug, k), fieldText(row.slug, stored, k), fields[k] ?? "", `change it in Harbour: ${pageInHarbour(id)}`);
  }
  return { row, live, next: { ...live, fields }, changed };
}

/** Change them, as the owner allowed: saved as the page's draft and
 *  published, as the editor's Save and Publish, so it is a version the page's
 *  history can put back. Each step is audited via the key. */
export async function changeNamedPageForKey(actor: Actor, id: string, body: Record<string, unknown>): Promise<{ id: string; address: string; fields: string[] }> {
  const plan = await assertNamedPageChange(actor, id, body);
  const { publishPage, saveDraft } = await import("./site-pages.js");
  await saveDraft(actor, id, { content: plan.next, expectedUpdatedAt: plan.row.updatedAt.toISOString() });
  const page = await publishPage(actor, id, "draft");
  return { id, address: at(page.slug), fields: plan.changed };
}

// ── A section of the site offline, and back ──────────────────────────────────

export const PAGES_LINK = (): string => `${baseUrl()}/admin/website`;

type SectionPlan = { section: AppSectionKey; offline: boolean; now: AppSectionKey[] };

function sectionArgs(body: Record<string, unknown>): { section: AppSectionKey; offline: boolean } {
  const section = body.section;
  if (typeof section !== "string" || !(APP_SECTION_KEYS_HERE as readonly string[]).includes(section)) throw new ServiceError("invalid", `Name the section: ${APP_SECTION_KEYS_HERE.join(", ")}`);
  if (typeof body.offline !== "boolean") throw new ServiceError("invalid", "Say whether it goes offline (true) or back on the site (false)");
  return { section: section as AppSectionKey, offline: body.offline };
}

/** May `actor` take this section offline, or put it back? Website at Edit, as
 *  the Pages screen's switch (`setSectionsOffline`), and a change to make. */
export async function assertSectionSwitch(actor: Actor, body: Record<string, unknown>): Promise<SectionPlan> {
  assertSection(actor, "website", "write");
  const { section, offline } = sectionArgs(body);
  const { storedOfflineSections } = await import("./settings.js");
  const now = await storedOfflineSections();
  const name = sectionInfo(section).label;
  if (offline && now.includes(section)) throw new ServiceError("invalid", `${name} is offline already.`);
  if (!offline && !now.includes(section)) throw new ServiceError("invalid", `${name} is on the site already.`);
  return { section, offline, now };
}

/** The pages a section's switch moves: those filed under it that are on the
 *  site, going off with it, or those that came off with it, going back. */
async function sectionPages(section: AppSectionKey, offline: boolean): Promise<{ id: string; slug: string }[]> {
  if (!offline) return db.select({ id: sitePages.id, slug: sitePages.slug }).from(sitePages).where(eq(sitePages.unpublishedWithSection, section)).orderBy(sitePages.slug);
  const { navSubtree } = await import("./site-nav.js");
  const ids = pageIdsUnderSection(await navSubtree(), section);
  if (!ids.length) return [];
  return db.select({ id: sitePages.id, slug: sitePages.slug }).from(sitePages).where(and(inArray(sitePages.id, ids), isNotNull(sitePages.published))).orderBy(sitePages.slug);
}

/** Take it offline or put it back, as the owner allowed (`setSectionsOffline`,
 *  the Pages screen's switch), the rest of the list as it is now. */
export async function switchSectionForKey(actor: Actor, body: Record<string, unknown>): Promise<{ section: AppSectionKey; offline: boolean; pages: string[]; offline_sections: AppSectionKey[] }> {
  const { section, offline, now } = await assertSectionSwitch(actor, body);
  const pages = (await sectionPages(section, offline)).map((p) => at(p.slug));
  const { setSectionsOffline } = await import("./site-pages.js");
  const after = await setSectionsOffline(actor, offline ? [...now, section] : now.filter((k) => k !== section));
  return { section, offline, pages, offline_sections: after };
}

// ── The whole site offline, and back ─────────────────────────────────────────

function siteArgs(body: Record<string, unknown>): boolean {
  if (typeof body.offline !== "boolean") throw new ServiceError("invalid", "Say whether the site goes offline (true) or back (false)");
  return body.offline;
}

/** May `actor` throw the kill switch, or put the site back? A superadmin's
 *  key with Website at Edit (`assertSiteSwitch`), and a change to make. */
export async function assertSiteSwitchForKey(actor: Actor, body: Record<string, unknown>): Promise<boolean> {
  const { assertSiteSwitch, siteIsOffline } = await import("./settings.js");
  assertSiteSwitch(actor);
  const offline = siteArgs(body);
  const now = await siteIsOffline();
  if (offline && now) throw new ServiceError("invalid", "The whole site is offline already.");
  if (!offline && !now) throw new ServiceError("invalid", "The whole site is on already.");
  return offline;
}

/** Throw it or put it back, as the owner allowed (`setSiteOffline`, the
 *  Pages screen's Danger zone), audited via the key. */
export async function switchSiteForKey(actor: Actor, body: Record<string, unknown>): Promise<{ offline: boolean }> {
  const offline = await assertSiteSwitchForKey(actor, body);
  const { setSiteOffline } = await import("./settings.js");
  return { offline: await setSiteOffline(actor, offline) };
}
