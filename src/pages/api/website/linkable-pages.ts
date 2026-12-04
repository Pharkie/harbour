import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { listLinkablePages } from "../../../services/site-pages.js";

// Pages a "Link to a page" block can point at. Published ones only: a link into
// a draft is a link into a 404 for everybody but staff.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json({ pages: await listLinkablePages(locals.actor) }));
