import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { createPage, listPages } from "../../../../services/site-pages.js";

// Website → Pages: the list, and creating one. Gated on the `website` section
// inside the service, so a scoped role can't reach it by URL.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json({ pages: await listPages(locals.actor) }));

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { slug?: string; title?: string; heading?: string; navParent?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  // `navParent` is where the page goes in the site's navigation: "menu" for the
  // top menu, a `site_nav_entries` id for a section or a group, "none" for "Not
  // in any menu" (`NO_MENU_PLACEMENT`). Absent means
  // "not placed" — the shape every caller before the New page dialog used, and
  // the one the importer still needs.
  const page = await createPage(locals.actor, {
    slug: body.slug ?? "",
    title: body.title ?? "",
    heading: body.heading ?? "",
    ...(typeof body.navParent === "string" && body.navParent ? { navParent: body.navParent } : {}),
  });
  return Response.json(page, { status: 201 });
});
