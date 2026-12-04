import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { deleteFolder, moveFolder, moveFolderTo, renameFolder, setFolderMembersOnly } from "../../../../services/site-media.js";

// Rename one, reorder it, put it inside another folder, or remove it. Removing
// a folder does NOT remove its contents — files and subfolders move to the
// folder it was in, which is what makes the delete a one-step act.
export const prerender = false;

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  // Three different acts on one route, chosen by which field arrived — never a
  // spread of the body into the service.
  if (body.move === "up" || body.move === "down") {
    return Response.json({ folders: await moveFolder(locals.actor, params.id!, body.move) });
  }
  if ("parentId" in body) {
    return Response.json({ folders: await moveFolderTo(locals.actor, params.id!, typeof body.parentId === "string" ? body.parentId : null) });
  }
  if ("membersOnly" in body) {
    return Response.json(await setFolderMembersOnly(locals.actor, params.id!, body.membersOnly === true));
  }
  return Response.json(await renameFolder(locals.actor, params.id!, { name: typeof body.name === "string" ? body.name : "" }));
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  // The counts of what moved, so the screen can say what happened rather than
  // leaving somebody to find out.
  return Response.json(await deleteFolder(locals.actor, params.id!));
});
