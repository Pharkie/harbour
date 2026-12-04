import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { listLinkablePagesForJournal } from "../../../services/site-pages.js";

// The link picker of a journal page, for a Journal admin (who has no Website access).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json({ pages: await listLinkablePagesForJournal(locals.actor) }));
