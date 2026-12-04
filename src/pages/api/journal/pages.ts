import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { listJournalPages } from "../../../services/site-pages.js";

// The journal's own pages (About the journal, Information for contributors,
// Editorial board & readers), for Admin > Journal. Gated on the Journal section.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json({ pages: await listJournalPages(locals.actor) }));
