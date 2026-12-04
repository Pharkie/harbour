import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { offlineSections } from "../../../services/settings.js";
import { listNav, listNavTree, navTargets, setNav, type NavItemInput } from "../../../services/site-nav.js";

// The public site's top menu. See src/lib/site-nav.ts for the cap and the
// default; services/site-nav.ts holds the rules.
export const prerender = false;

// The menu and what it may be pointed at ride together, the way the kill switch
// rides with the section list next door: one screen, one request, so it cannot
// render a state that has never existed, a menu from one moment and a set of
// pages from another.
//
// 🛑 `offline` RIDES ALONG FOR THE SAME REASON, and it is what stops this screen
// lying. Three of the menu's default items are app SECTIONS (find-a-therapist,
// events, journal), and hiding one of those is a decision taken on Website →
// Pages, not here; without this the admin menu would list "Journal" as showing
// while the public header drops it (TopNav.astro filters offline sections).
//
// It is a READOUT, not the control: taking a section off the site stays in one
// place. `listNav` has already asserted website:read, which is the same door the
// sections endpoint puts in front of the same fact.
// 🛑 `tree` RIDES ALONG TOO, for the same reason. Website → Navigation shows
// the menu, both section rails and the footer on one screen, and they are one
// tree: fetching the rails separately would let the screen render a menu from
// one moment and the rails hanging off it from another.
export const GET: APIRoute = jsonRoute(async ({ locals }) =>
  Response.json({
    items: await listNav(locals.actor),
    targets: await navTargets(locals.actor),
    offline: await offlineSections(),
    tree: await listNavTree(locals.actor),
  }),
);

// PUT, because the menu is REPLACED rather than added to. It is one short
// ordered list edited on one screen; three verbs would let the order and the
// contents disagree halfway through somebody dragging a row.
export const PUT: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body: unknown = await request.json().catch(() => null);
  const raw = body && typeof body === "object" ? (body as { items?: unknown }).items : null;
  // 🛑 Malformed input is a 400, never []. Coercing junk to the empty list would
  // silently wipe the Society's navigation.
  if (!Array.isArray(raw)) return Response.json({ error: "items must be a list" }, { status: 400 });

  // Built field by field, never spread: the request decides WHICH page, never
  // what a menu item is or what it is called. A `label` is not read: a page is
  // called what the page is called.
  const items: NavItemInput[] = raw.map((entry) => {
    const o = (entry ?? {}) as Record<string, unknown>;
    return {
      pageId: typeof o.pageId === "string" ? o.pageId : null,
      slug: typeof o.slug === "string" ? o.slug : null,
    };
  });
  const saved = await setNav(locals.actor, items);
  // 🛑 THE TREE COMES BACK TOO, for the reason it rides along on the GET: the
  // menu's first level IS the tree's, so a save that answered with the menu
  // alone would leave the screen drawing rails that hang off entries it has just
  // been told nothing about — a section detached from the menu keeps its rail,
  // and the screen has to be able to show that.
  return Response.json({ items: saved, tree: await listNavTree(locals.actor) });
});
