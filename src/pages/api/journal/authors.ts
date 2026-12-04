import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { listAuthorsForAdmin } from "../../../services/journal-authors.js";
import { createAuthor } from "../../../services/journal.js";

// The managed author list: the article editor's author picker reads it, and so
// does the author register at /journal/authors. One response, a superset of what
// the picker needs, rather than two lists of the same people.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  return Response.json({ authors: await listAuthorsForAdmin(locals.actor) });
});

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { name?: unknown; affiliation?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) return Response.json({ error: "name is required" }, { status: 400 });
  const author = await createAuthor(locals.actor, { name, affiliation: typeof body.affiliation === "string" ? body.affiliation : undefined });
  return Response.json({ author });
});
