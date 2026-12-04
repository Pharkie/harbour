import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { pageInNav, pageNavPlacements } from "../../../../../services/site-nav.js";
import { pagesLinkingTo, pagesUnderPage } from "../../../../../services/site-pages.js";

// What points at this page. Asked before deleting or taking it offline, so the
// person doing it knows what stops working.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  // The capability check the whole answer rides on. `pageInNav` and
  // `pageNavPlacements` take no actor — they are the guards the service calls on
  // its own behalf — so the reads here are authorised by `pagesLinkingTo` before
  // anything else runs.
  const pages = await pagesLinkingTo(locals.actor, params.id!);
  // `menu` is the LABEL the top menu gives this page, or null. A label rather
  // than a boolean so the editor can say which item it is looking at.
  //
  // `nav` is every place in the tree that carries it, named by its trail. Two
  // different questions and both are needed: the menu is a REFUSAL for a
  // delete (the page cannot be deleted while it is in the header), and every
  // place, the menu included, is a CONSEQUENCE of an unpublish (the link goes
  // quiet). Decision 4, docs/site-navigation.md.
  // `alsoOff` is the pages that would come off the site with this one: every
  // page under it in the tree that is on the site today. A confirmation lists
  // them BY NAME before the press, and `unpublishPage` takes exactly this set,
  // from the same rule.
  const alsoOff = (await pagesUnderPage(params.id!)).filter((p) => p.published);
  return Response.json({
    pages,
    menu: await pageInNav(params.id!),
    nav: await pageNavPlacements(params.id!),
    alsoOff: alsoOff.map((p) => ({ id: p.id, name: p.name })),
  });
});
