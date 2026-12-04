import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { deleteFile, fileLinkLines, updateFile, type UpdateFileInput } from "../../../../services/site-media.js";

// Rename, describe, date, or move to another folder. New bytes for the same
// file are `replace.ts`.
export const prerender = false;

// What else links to it (emails, event pages, journal articles), for the
// delete warning to name before anyone confirms.
export const GET: APIRoute = jsonRoute(async ({ params, locals }) => Response.json({ links: await fileLinkLines(locals.actor, params.id!) }));

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  // Field by field. A spread would let a request set `sortOrder` on something
  // that never offers it, or slip in a key the service later starts reading.
  const input: UpdateFileInput = {};
  if (typeof body.title === "string") input.title = body.title;
  if (typeof body.alt === "string") input.alt = body.alt;
  if (body.year === null || typeof body.year === "number") input.year = body.year;
  // `null` is the real value that unfiles a file, so it is not the same as absent.
  if (body.folderId === null || typeof body.folderId === "string") input.folderId = body.folderId;
  if (typeof body.sortOrder === "number") input.sortOrder = body.sortOrder;
  // `null` clears the cover, so — as with folderId — it is a real value and not
  // the same as the key being absent, which leaves the cover alone.
  if (body.coverFileId === null || typeof body.coverFileId === "string") input.coverFileId = body.coverFileId;
  return Response.json(await updateFile(locals.actor, params.id!, input));
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  await deleteFile(locals.actor, params.id!);
  return new Response(null, { status: 204 });
});
