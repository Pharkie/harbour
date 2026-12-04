import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { createFolder, listFoldersWithLists } from "../../../../services/site-media.js";

// Folders the Society creates and owns. They replaced three document categories
// fixed in a TypeScript union, which is the opposite of what a CMS is for.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json(await listFoldersWithLists(locals.actor)));

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const folder = await createFolder(locals.actor, {
    name: typeof body.name === "string" ? body.name : "",
    parentId: typeof body.parentId === "string" ? body.parentId : null,
  });
  return Response.json(folder, { status: 201 });
});
