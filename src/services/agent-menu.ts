
import { and, eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { sitePages } from "../db/schema/index.js";

import { baseUrl } from "../lib/env.js";
import { planAddresses, type AddressChange } from "../lib/page-address.js";
import { isUuid, normaliseSlug } from "../lib/site-blocks.js";
import { codedRouteName, NAV_CODED_ROUTES, pageMenuName, type NavTreeEntry } from "../lib/site-nav.js";
import { assertVisible, keyWords } from "./agent-changes.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import {
  addNavEntry,
  menuAddressNodes,
  moveNavEntry,
  navTreeEntries,
  planNavAdd,
  planNavMove,
  planNavRemoval,
  removeNavEntry,
  reorderNavLevel,
} from "./site-nav.js";

// THE SITE'S NAVIGATION THROUGH A KEY (phase B, as services/agent-changes.ts):
// what the Menu and Footer screens do, one act each. A level put in a new
// order, an entry moved to another place, an existing page or one of the
// site's own sections added, and an entry taken out. Each is held for the
// key's owner, who reads every level it touches before and after by its
// labels, and every address that changes; each goes through the screens' own
// service (services/site-nav.ts), so the caches, the addresses, the footer's
// required pages and the audit are the screens'.
//
// 🛑 NOT HERE, as not on those screens: an entry's label (a page is called
// what the page is called: change_live_page), a new heading or outside link
// (the screens make neither), a page's address and whether it is on the site.

type Root = "menu" | "footer";

export const menuInHarbour = (): string => `${baseUrl()}/admin/website`;
const IN_HARBOUR = `Do that in Harbour: ${menuInHarbour()}`;

/** The most addresses one change may move: the owner reads every one. */
export const MOVED_ADDRESSES_SHOWN = 20;

/** One level, in the order the site draws it. */
const levelOf = (tree: readonly NavTreeEntry[], root: Root, parentId: string | null): NavTreeEntry[] =>
  tree.filter((e) => e.root === root && e.parentId === parentId).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
const idsAt = (tree: readonly NavTreeEntry[], root: Root, parentId: string | null): string[] => levelOf(tree, root, parentId).map((e) => e.id);

/** A label as a hold quotes it: on one line, nothing hidden, no link drawn. */
const said = (label: string): string => keyWords(label) || "(no name)";

/**
 * An entry as a hold names it: its label, and its address beside it where two
 * at a level share a label, "News (/about/news)".
 * 🛑 A PAGE NOT ON THE SITE IS CALLED WHAT ITS DRAFT IS CALLED, and a key may
 * write a draft's words (`update_page_draft`), so such an entry is named by
 * its address alone, never its label: the owner reads only Harbour's words.
 */
const named = (e: Pick<NavTreeEntry, "label" | "slug" | "published">, twin = false): string =>
  !e.published ? `a page not on the site (/${e.slug ?? ""})` : twin && e.slug !== null ? `${said(e.label)} (/${e.slug})` : said(e.label);
const quoted = (e: Pick<NavTreeEntry, "label" | "slug" | "published">): string => (e.published ? `“${said(e.label)}”` : named(e));

const upFirst = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);
const rootName = (root: Root): string => (root === "menu" ? "The top menu" : "The footer");

/** A level by name, mid-sentence: "“About” in the top menu", "the top menu", "the footer". */
function placeName(tree: readonly NavTreeEntry[], root: Root, parentId: string | null): string {
  const parent = parentId ? tree.find((e) => e.id === parentId) : null;
  return parent ? `${quoted(parent)} in the ${root === "menu" ? "top menu" : "footer"}` : rootName(root).toLowerCase();
}

/** The labels of the entries `ids` names; `extra` is an entry not yet in the tree. */
function levelEntries(tree: readonly NavTreeEntry[], ids: readonly string[], extra?: { id: string; label: string }): { label: string }[] {
  const byId = new Map(tree.map((e) => [e.id, e] as const));
  const shown = ids.map((id) => (extra && id === extra.id ? null : byId.get(id)));
  const seen = new Map<string, number>();
  for (const e of shown) if (e) seen.set(said(e.label), (seen.get(said(e.label)) ?? 0) + 1);
  if (extra) seen.set(said(extra.label), (seen.get(said(extra.label)) ?? 0) + 1);
  return ids.map((id, i) => {
    const e = shown[i];
    const label = upFirst(e ? named(e, (seen.get(said(e.label)) ?? 0) > 1) : said(extra!.label));
    return { label };
  });
}

/** "About: About the <short name>, A short history, News", by the labels of `ids`. */
function levelLine(tree: readonly NavTreeEntry[], root: Root, parentId: string | null, ids: readonly string[], extra?: { id: string; label: string }): string {
  const parent = parentId ? tree.find((e) => e.id === parentId) : null;
  const labels = levelEntries(tree, ids, extra).map((e) => e.label);
  return `${parent ? quoted(parent) : rootName(root)}: ${labels.length ? labels.join(", ") : "nothing"}`;
}

function assertAddressesShown(changes: readonly AddressChange[]): void {
  if (changes.length > MOVED_ADDRESSES_SHOWN) throw new ServiceError("invalid", `That changes the addresses of ${changes.length} pages, too many to show its owner. ${IN_HARBOUR}`);
}

// ── Where a change goes: a root and a parent ─────────────────────────────────

type Place = { root: Root; parentId: string | null };

/** The level a call names: `parent_id` (an entry's id, or null for a root's
 *  own level) and, at a root's own level, `root` (the top menu unless "footer"). */
function placeOf(tree: readonly NavTreeEntry[], body: Record<string, unknown>): Place {
  const p = body.parent_id;
  if (p !== null && p !== undefined && !(typeof p === "string" && isUuid(p))) throw new ServiceError("invalid", "Give parent_id as an entry's id from get_menu, or null for the menu's or the footer's own level.");
  const parentId = (p as string | null | undefined) ?? null;
  if (body.root !== undefined && body.root !== "menu" && body.root !== "footer") throw new ServiceError("invalid", "Give root as menu or footer.");
  if (!parentId) return { root: body.root === "footer" ? "footer" : "menu", parentId: null };
  const parent = tree.find((e) => e.id === parentId);
  if (!parent) throw new ServiceError("not_found", "No such entry in the site's navigation. Read it again with get_menu.");
  return { root: parent.root, parentId };
}

/** `position` at a level of `last` entries: 0 to `last`, last when left out. */
function positionOf(body: Record<string, unknown>, last: number): number {
  const p = body.position;
  if (p === undefined || p === null) return last;
  if (typeof p !== "number" || !Number.isInteger(p) || p < 0 || p > last) throw new ServiceError("invalid", `Give position as a number from 0 to ${last}, or leave it out to put it last.`);
  return p;
}

const inserted = (ids: readonly string[], id: string, at: number): string[] => [...ids.slice(0, at), id, ...ids.slice(at)];

/** After a service put an entry last, into its place: the level's own reorder. */
async function intoPlace(actor: Actor, place: Place, id: string, at: number): Promise<boolean> {
  const now = idsAt(await navTreeEntries(), place.root, place.parentId);
  const order = inserted(
    now.filter((x) => x !== id),
    id,
    at,
  );
  if (!now.includes(id) || order.every((x, i) => now[i] === x)) return true;
  try {
    await reorderNavLevel(actor, place.root, place.parentId, order);
    return true;
  } catch (e) {
    // The level changed in Harbour between the two steps: the entry stays
    // last, and the answer says so.
    if (e instanceof ServiceError) return false;
    throw e;
  }
}

// ── The navigation, read ─────────────────────────────────────────────────────

export type MenuNode = { id: string; label: string; kind: NavTreeEntry["kind"]; address: string | null; page_id: string | null; on_site: boolean; position: number; children: MenuNode[] };

/** The top menu and the footer as trees, each level in the order the site draws it. */
export async function menuTree(actor: Actor): Promise<{ menu: MenuNode[]; footer: MenuNode[] }> {
  assertSection(actor, "website", "read");
  const tree = await navTreeEntries();
  const build = (root: Root, parentId: string | null, seen: Set<string>): MenuNode[] =>
    levelOf(tree, root, parentId)
      .filter((e) => !seen.has(e.id))
      .map((e, position) => ({
        id: e.id,
        label: e.label,
        kind: e.kind,
        address: e.slug === null ? null : `/${e.slug}`,
        page_id: e.pageId,
        on_site: e.published,
        position,
        children: build(root, e.id, new Set([...seen, e.id])),
      }));
  return { menu: build("menu", null, new Set()), footer: build("footer", null, new Set()) };
}

// ── One level in a new order ─────────────────────────────────────────────────

function idsOf(body: Record<string, unknown>): string[] {
  const ids = body.ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((v) => typeof v === "string")) throw new ServiceError("invalid", "Give ids: every entry at that level, in the new order.");
  return ids as string[];
}

/**
 * May `actor` put this level in this order? Website at Edit first. Then the
 * ids must be exactly the level's entries (none left out, none added, none
 * twice: `reorderNavLevel`'s own rule), in a new order.
 */
export async function assertMenuReorder(actor: Actor, body: Record<string, unknown>): Promise<Place & { ids: string[] }> {
  assertSection(actor, "website", "write");
  const tree = await navTreeEntries();
  const place = placeOf(tree, body);
  const ids = idsOf(body);
  const before = idsAt(tree, place.root, place.parentId);
  const given = new Set(ids);
  if (given.size !== ids.length || before.length !== ids.length || before.some((id) => !given.has(id))) {
    throw new ServiceError("invalid", `Give every entry of ${placeName(tree, place.root, place.parentId)} once, as get_menu lists them now: ${before.length}.`);
  }
  if (before.every((id, i) => ids[i] === id)) throw new ServiceError("invalid", "That is the order they are in now.");
  return { ...place, ids };
}

/** Put the level in order, as the owner allowed (`reorderNavLevel`, audited
 *  "Changed the site's navigation" via the key). */
export async function reorderMenuForKey(actor: Actor, body: Record<string, unknown>): Promise<{ level: string }> {
  const plan = await assertMenuReorder(actor, body);
  await reorderNavLevel(actor, plan.root, plan.parentId, plan.ids);
  const tree = await navTreeEntries();
  return { level: levelLine(tree, plan.root, plan.parentId, idsAt(tree, plan.root, plan.parentId)) };
}

// ── An entry to another place ────────────────────────────────────────────────

/**
 * May `actor` move this entry, with what is under it, to this place? Website
 * at Edit first. Then every refusal the screen's Move to… meets
 * (`planNavMove`: a heading, inside itself, too deep, a full menu, a clash,
 * Privacy or Terms leaving the footer, an address taken), a place that is not
 * where it is now (a new order there is `reorder_menu`), and no more
 * addresses changing than the owner can read.
 */
export async function assertMenuMove(actor: Actor, id: string, body: Record<string, unknown>): Promise<Place & { at: number }> {
  assertSection(actor, "website", "write");
  const tree = await navTreeEntries();
  const place = placeOf(tree, body);
  const entry = isUuid(id) ? tree.find((e) => e.id === id) : undefined;
  if (!entry) throw new ServiceError("not_found", "No such entry in the site's navigation. Read it again with get_menu.");
  if (entry.parentId === place.parentId && entry.root === place.root) throw new ServiceError("invalid", `“${said(entry.label)}” is already there. Put that level in a new order with reorder_menu.`);
  const plan = await planNavMove(actor, id, place);
  if (!plan) throw new ServiceError("invalid", `“${said(entry.label)}” is already there.`);
  assertAddressesShown(plan.changes);
  return { ...place, at: positionOf(body, idsAt(tree, place.root, place.parentId).length) };
}

/** Move it, as the owner allowed (`moveNavEntry`, the screen's Move to…, which
 *  puts it last), then into its place there (`reorderNavLevel`). Each audited
 *  "Changed the site's navigation" via the key. */
export async function moveMenuEntryForKey(actor: Actor, id: string, body: Record<string, unknown>): Promise<{ label: string; placed: boolean; level: string; addresses: { from: string; to: string }[] }> {
  const place = await assertMenuMove(actor, id, body);
  const plan = await planNavMove(actor, id, place);
  await moveNavEntry(actor, id, place);
  const placed = await intoPlace(actor, place, id, place.at);
  const tree = await navTreeEntries();
  return {
    label: plan?.name ?? "",
    placed,
    level: levelLine(tree, place.root, place.parentId, idsAt(tree, place.root, place.parentId)),
    addresses: (plan?.changes ?? []).map((c) => ({ from: `/${c.from}`, to: `/${c.to}` })),
  };
}

// ── An existing page or section added ────────────────────────────────────────

/** What a call adds: a page by `page_id`, or one of the site's own sections by
 *  `address` ("/events"). */
function targetOf(body: Record<string, unknown>): { pageId: string | null; slug: string | null } {
  const pageId = typeof body.page_id === "string" ? body.page_id : null;
  const address = typeof body.address === "string" ? body.address.replace(/^\/+/, "") : null;
  if (Boolean(pageId) === Boolean(address)) throw new ServiceError("invalid", `Give page_id (a page on the site, from find_pages) or address (one of ${NAV_CODED_ROUTES.map((r) => `/${r}`).join(", ")}), not both.`);
  return { pageId, slug: address };
}

/**
 * May `actor` add this page or section here? Website at Edit first. Then
 * every refusal the screens' Add meets (`planNavAdd`: a page not on the site,
 * an address that is not one of the site's sections, too deep, a full menu,
 * already there, an address taken), no more addresses changing than the
 * owner can read, and no name holding a character the owner cannot see.
 */
export async function assertMenuAdd(actor: Actor, body: Record<string, unknown>): Promise<Place & { target: { pageId: string | null; slug: string | null }; at: number }> {
  assertSection(actor, "website", "write");
  const tree = await navTreeEntries();
  const place = placeOf(tree, body);
  const target = targetOf(body);
  const plan = await planNavAdd(actor, place, target);
  assertAddressesShown(plan.changes);
  // The card quotes the label cleaned (`said`): one hiding a character the
  // owner cannot see would go into the menu as they never read it.
  const adding = await addedEntry(target, place);
  if (adding) assertVisible("page's menu name", "", adding.name);
  return { ...place, target, at: positionOf(body, idsAt(tree, place.root, place.parentId).length) };
}

/** What an add would put in, read as `planNavAdd` reads it: the name, the
 *  address, and the address a page in no menu takes from its new place. */
async function addedEntry(target: { pageId: string | null; slug: string | null }, place: Place): Promise<{ name: string; address: string; changes: AddressChange[] } | null> {
  if (!target.pageId) {
    const slug = normaliseSlug(target.slug ?? "");
    return slug && NAV_CODED_ROUTES.includes(slug) ? { name: codedRouteName(slug), address: slug, changes: [] } : null;
  }
  if (!isUuid(target.pageId)) return null;
  const [page] = await db
    .select({ slug: sitePages.slug, title: sql<string | null>`${sitePages.published} ->> 'title'`, heading: sql<string | null>`${sitePages.published} ->> 'heading'` })
    .from(sitePages)
    .where(and(eq(sitePages.id, target.pageId), sql`${sitePages.published} is not null`))
    .limit(1);
  if (!page) return null;
  const nodes = await menuAddressNodes();
  const changes =
    place.root === "menu" && !nodes.some((n) => n.pageId === target.pageId)
      ? planAddresses([...nodes, { id: "new", parentId: null, kind: "page", pageId: target.pageId, slug: page.slug }], "new", place.parentId)
      : [];
  return { name: pageMenuName(page.title, page.heading, page.slug), address: page.slug, changes };
}

/** Add it, as the owner allowed (`addNavEntry`, which puts it last), then into
 *  its place (`reorderNavLevel`). Audited "Changed the site's navigation" via the key. */
export async function addMenuEntryForKey(actor: Actor, body: Record<string, unknown>): Promise<{ id: string | null; placed: boolean; level: string }> {
  const plan = await assertMenuAdd(actor, body);
  const tree = await addNavEntry(actor, plan, plan.target);
  // The one entry at that level for this page or section: the service allows no second.
  const slug = plan.target.slug ? normaliseSlug(plan.target.slug) : null;
  const made = levelOf(tree, plan.root, plan.parentId).find((e) => (plan.target.pageId ? e.pageId === plan.target.pageId : e.kind === "route" && e.slug === slug))?.id ?? null;
  const placed = made ? await intoPlace(actor, plan, made, plan.at) : false;
  const now = await navTreeEntries();
  return { id: made, placed, level: levelLine(now, plan.root, plan.parentId, idsAt(now, plan.root, plan.parentId)) };
}

// ── An entry taken out ───────────────────────────────────────────────────────

/** May `actor` take this entry out? Website at Edit, then `planNavRemoval`'s
 *  refusals: entries under it, a heading, Privacy or Terms leaving the footer. */
export async function assertMenuRemove(actor: Actor, id: string): Promise<void> {
  assertSection(actor, "website", "write");
  if (!isUuid(id) || !(await navTreeEntries()).some((e) => e.id === id)) throw new ServiceError("not_found", "No such entry in the site's navigation. Read it again with get_menu.");
  await planNavRemoval(actor, id);
}

/** Take it out, as the owner allowed (`removeNavEntry`, the screen's "Not in
 *  any menu"), audited "Changed the site's navigation" via the key. */
export async function removeMenuEntryForKey(actor: Actor, id: string): Promise<{ label: string; level: string }> {
  await assertMenuRemove(actor, id);
  const tree = await navTreeEntries();
  const entry = tree.find((e) => e.id === id)!;
  await removeNavEntry(actor, id);
  const now = await navTreeEntries();
  return { label: entry.label, level: levelLine(now, entry.root, entry.parentId, idsAt(now, entry.root, entry.parentId)) };
}
