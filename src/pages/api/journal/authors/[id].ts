import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { deleteAuthor, getAuthorForAdmin, updateAuthor, type AuthorPatch } from "../../../../services/journal-authors.js";

// One journal author: GET the record with its articles and the keys that resolve
// to it, PATCH name / affiliation / ORCID iD, DELETE when nothing is on the
// byline. The merge is its own route, ./[id]/merge.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const author = await getAuthorForAdmin(locals.actor, params.id ?? "");
  if (!author) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ author });
});

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const patch: AuthorPatch = {};
  if (typeof body.name === "string") patch.name = body.name;
  if (body.affiliation === null || typeof body.affiliation === "string") patch.affiliation = body.affiliation as string | null;
  if (body.orcid === null || typeof body.orcid === "string") patch.orcid = body.orcid as string | null;
  return Response.json({ author: await updateAuthor(locals.actor, params.id ?? "", patch) });
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  await deleteAuthor(locals.actor, params.id ?? "");
  return Response.json({ ok: true });
});
