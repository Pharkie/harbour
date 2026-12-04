// A page's address follows where it sits in the top menu.
//
// The rule, whole: a page lives at the address of the place it sits in, plus
// its own last part. Under the Journal, "Information for contributors" is
// `/journal/for-contributors`; at the menu's own level it would be
// `/for-contributors`. The place's address is the nearest entry at or above it
// that HAS one: a page's, or a code route's (`/journal`). A heading has none, so
// what sits under a heading takes the address of whatever is above the heading.
//
// 🛑 ONLY WHAT MOVES IS RE-ADDRESSED. Some of the tree does not follow the rule
// (`/constitution` sits under About → Governance, `/bursary` under About), and
// nothing here goes looking for pages to tidy. A page is re-addressed when it is
// moved, and the pages under it follow it, each keeping its own last part. A
// page whose address did not change takes nothing with it, so moving a SECTION
// (a code route, whose address never changes) re-addresses nothing at all.
//
// 🛑 A PAGE IN THE MENU TWICE IS NOT MOVED BY MOVING ONE OF THEM. About is a
// section and also the first link of its own rail, and moving that link into
// the Journal must not take `/about` to `/journal/about`. With two places
// there is no saying which one the page lives in, so neither moves it — the
// editor's own "Change" still does.
//
// 🛑 A FIELD PAGE NEVER MOVES ADDRESS. It is read by its address
// (`getPageFields`), so its words would vanish at any other one. It still
// carries its children's addresses like any page.
//
// 🛑 UNDER A PLACE WHOSE ADDRESS THE CODE OWNS, THE PAGE GOES TO THE TOP LEVEL.
// `/events/<anything>` is an event and `/find-a-therapist/<anything>` a
// therapist, so a page filed under Events lives at `/<its last part>` — the
// rule New page's suggestion follows too (`suggestAddress`), so the two cannot
// offer different addresses for one place. The Journal is not one of these: a
// page may live one part below it (lib/site-routes.ts, SHARED_PREFIXES).
//
// 🛑 THE PLACE, NOT THE ONE ADDRESS (`codeOwnsBelow`, #763). An address the
// code holds on its own — `/about/news/bulletin-content`, which forwards to the
// bulletin guideline — is not a place the code owns: a page moved into News
// under that last part keeps the rule's address, and the move is refused with a
// sentence, the way an address another page holds refuses it.
//
// Client-safe and pure, because the Move to… dialog shows the address a page
// will have before anybody picks, and the service must arrive at the same one.
// Two derivations would be a dialog promising one address and the site serving
// another.

import { isFieldPage } from "./site-fields.js";
import { codeOwnsBelow } from "./site-routes.js";

/** What a tree entry needs to say for its address to be worked out. `slug` is
 *  the address it resolves to, or null for a heading. */
export type AddressNode = { id: string; parentId: string | null; kind: string; pageId: string | null; slug: string | null };

/** One page whose address a move changes. */
export type AddressChange = { pageId: string; from: string; to: string };

/** The last part of an address: `journal/for-contributors` → `for-contributors`. */
export const leafOf = (slug: string): string => slug.slice(slug.lastIndexOf("/") + 1);

/** A last part under a place's address; the menu's own level is "". Under a
 *  place the code owns outright, the top level (see the header). */
export function joinAddress(under: string, leaf: string): string {
  if (!under || codeOwnsBelow(under)) return leaf;
  return `${under}/${leaf}`;
}

/**
 * The address a place hands to what sits in it: the nearest entry at or above
 * `parentId` that has an address, or "" at the menu's own level.
 */
export function placeAddress(nodes: readonly AddressNode[], parentId: string | null): string {
  const byId = new Map(nodes.map((n) => [n.id, n] as const));
  const seen = new Set<string>();
  let cursor = parentId ? byId.get(parentId) : undefined;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    if (cursor.kind !== "heading" && cursor.slug !== null) return cursor.slug;
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return "";
}

/**
 * Every page whose address changes when `entryId` sits under `parentId`: the
 * page the entry carries, then each page under it, following its parent.
 *
 * `startSlug` is the moved page's new address when somebody chose it — the
 * editor's "Change", which edits the last part and keeps the rest. Absent, it is
 * worked out from the place.
 *
 * A field page (`isFieldPage`) never moves: the code reads it by its address.
 *
 * Only changes are returned; a page already at its address is not in the list.
 * A page the subtree carries twice is planned once, from the first place met.
 */
export function planAddresses(
  nodes: readonly AddressNode[],
  entryId: string,
  parentId: string | null,
  opts: { startSlug?: string } = {},
): AddressChange[] {
  const after = nodes.map((n) => (n.id === entryId ? { ...n, parentId } : n));
  const start = after.find((n) => n.id === entryId);
  if (!start) return [];
  const places = new Map<string, number>();
  for (const n of after) if (n.pageId) places.set(n.pageId, (places.get(n.pageId) ?? 0) + 1);
  const plan = new Map<string, AddressChange>();
  const seen = new Set<string>();

  const visit = (node: AddressNode, under: string, first: boolean): void => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    let own: string;
    let changed: boolean;
    if (node.kind === "heading" || node.slug === null) {
      // No address of its own: what is under it takes the address above it,
      // which has changed, or this would not have been visited.
      own = under;
      changed = !first;
    } else if (!node.pageId) {
      // A code route owns its address.
      own = node.slug;
      changed = false;
    } else if (isFieldPage(node.slug)) {
      own = node.slug;
      changed = false;
    } else if ((places.get(node.pageId) ?? 0) > 1 && !(first && opts.startSlug !== undefined)) {
      // In the menu twice: About is a section AND the first link of its own
      // rail. Moving one of the two is moving a link, and the page stays where
      // it lives.
      own = node.slug;
      changed = false;
    } else if (plan.has(node.pageId)) {
      own = plan.get(node.pageId)!.to;
      changed = true;
    } else {
      const to = first && opts.startSlug !== undefined ? opts.startSlug : joinAddress(under, leafOf(node.slug));
      own = to;
      changed = to !== node.slug;
      if (changed) plan.set(node.pageId, { pageId: node.pageId, from: node.slug, to });
    }
    if (!changed) return;
    for (const child of after.filter((n) => n.parentId === node.id)) visit(child, own, false);
  };

  visit(start, placeAddress(after, parentId), true);
  return [...plan.values()];
}
