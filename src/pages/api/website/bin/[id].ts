import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { purgeFile, restoreFile } from "../../../../services/site-file-bin.js";

// One file in the bin: put back where it was, or deleted for good.
export const prerender = false;

// Restore takes `into`, a folder, when the screen asked for one (a members-only
// file whose folder has gone), and `openToEveryone` once the person has said a
// members-only file may be opened.
export const POST: APIRoute = jsonRoute(async ({ params, locals, request }) => {
  const body = (await request.json().catch(() => ({}))) as { into?: unknown; openToEveryone?: unknown };
  return Response.json(await restoreFile(locals.actor, params.id!, { ...(typeof body.into === "string" ? { into: body.into } : {}), openToEveryone: body.openToEveryone === true }));
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => Response.json(await purgeFile(locals.actor, params.id!)));
