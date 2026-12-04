import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { deleteNote } from "../../../../../services/members.js";

// Delete one staff note. Scoped to the member (id) so a note id alone can't reach
// across records. Admin-only.
export const prerender = false;

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const ok = await deleteNote(locals.actor, params.id ?? "", params.noteId ?? "");
  if (!ok) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ ok: true });
});
