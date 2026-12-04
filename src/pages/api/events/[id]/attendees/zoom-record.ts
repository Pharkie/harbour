import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { readZoomRecord } from "../../../../../services/event-attendees.js";

// Read Zoom's record of who joined an online event again, from its Attendees
// tab: for a report that came after the queue stopped retrying, or never came.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ locals, params }) => Response.json(await readZoomRecord(locals.actor, params.id ?? "")));
