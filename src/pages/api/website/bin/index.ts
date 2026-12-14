import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { emptyBin, listBin } from "../../../../services/site-file-bin.js";

// The Files screen's bin (services/site-file-bin.ts): what is in it, and
// emptying it, which deletes every file in it for good.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json({ files: await listBin(locals.actor) }));

export const DELETE: APIRoute = jsonRoute(async ({ locals }) => Response.json(await emptyBin(locals.actor)));
