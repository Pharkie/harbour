import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { eventFormDefaults } from "../../../services/events.js";

// The installation-wide fact the event form STATES but no event owns: whether
// Harbour makes the Zoom meeting itself.
//
// 🛑 IT EXISTS FOR THE CREATE PAGE, which has no event to read it off.
// `GET /api/events/:id` carries it, so the record does not need this; "Add
// an event" draws the same sentence before the row exists, and a create page
// that guessed it would tell the office Harbour was making a Zoom meeting it is
// not configured to make.
//
// Not on the settings endpoint: that needs `settings` permission and an events
// admin has none, so reading it there would blank the form for the very people
// the section is for.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json(await eventFormDefaults(locals.actor)));
