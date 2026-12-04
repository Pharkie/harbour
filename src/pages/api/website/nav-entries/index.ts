import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { addNavEntry, moveNavEntry, reorderNavLevel } from "../../../../services/site-nav.js";

// Everything in the site's navigation that is not the top menu's own list: a
// level put in a new order, and an entry moved to another parent.
//
// 🛑 THERE IS NO `hidden` OR `wording` FIELD. Where a page sits is a move (here
// or `DELETE …/[id]`, which is "Move to… → Other pages"); whether it is on
// the site is `…/pages/[id]/publish`, which never touches the tree; and a page
// is called what the page is called, renamed in its editor.
//
// 🛑 THE TOP MENU'S LIST STAYS ON `nav.ts`, and the split is by SHAPE rather
// than by level. The menu is one short list with a cap, edited whole, which is
// what `setNav` reconciles and what an out-of-process consumer PUTs. These are
// single acts on single entries (plus the reorder, which is one level), and a
// level-0 drag goes through the reorder here exactly as a rail's does.
export const prerender = false;

const str = (o: Record<string, unknown>, k: string): string | null => (typeof o[k] === "string" ? (o[k] as string) : null);

/** `menu` or `footer`, and nothing else reaches a service. */
const rootOf = (o: Record<string, unknown>): "menu" | "footer" | null => (o.root === "menu" || o.root === "footer" ? o.root : null);

// POST puts an EXISTING page or code route into the tree, at a place the caller
// names: the way back for a link taken out of the footer or a rail.
// `services/site-nav.ts` `addNavEntry` carries the rules.
export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body: unknown = await request.json().catch(() => null);
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const root = rootOf(o);
  if (!root) return Response.json({ error: "root is required" }, { status: 400 });
  const pageId = str(o, "pageId");
  const slug = str(o, "slug");
  if (!pageId && !slug) return Response.json({ error: "pageId or slug is required" }, { status: 400 });
  return Response.json({
    tree: await addNavEntry(locals.actor, { root, parentId: str(o, "parentId") }, { pageId, slug }),
  });
});

// PUT is the REORDER, and it takes the whole level. Never a pair of positions:
// two crossing moves would leave two entries sharing a number, and the site
// then draws whichever the database returned first (services/site-nav.ts).
export const PUT: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body: unknown = await request.json().catch(() => null);
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const root = rootOf(o);
  const ids = Array.isArray(o.ids) && o.ids.every((v) => typeof v === "string") ? (o.ids as string[]) : null;
  // 🛑 Malformed input is a 400, never an empty list. Coercing junk to [] would
  // put a whole level of the Society's navigation in an order nobody chose.
  if (!root || !ids) return Response.json({ error: "root and ids are required" }, { status: 400 });
  return Response.json({ tree: await reorderNavLevel(locals.actor, root, str(o, "parentId"), ids) });
});

// PATCH is one entry: where it sits. Built field by field, never spread — the
// request says WHICH entry and what to do to it, never what an entry is.
export const PATCH: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body: unknown = await request.json().catch(() => null);
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const id = str(o, "id");
  if (!id) return Response.json({ error: "id is required" }, { status: 400 });

  if ("parentId" in o) {
    const root = rootOf(o);
    if (!root) return Response.json({ error: "root is required" }, { status: 400 });
    return Response.json({ tree: await moveNavEntry(locals.actor, id, { root, parentId: str(o, "parentId") }) });
  }
  return Response.json({ error: "nothing to change" }, { status: 400 });
});
