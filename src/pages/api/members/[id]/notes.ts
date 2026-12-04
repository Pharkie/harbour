import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { addNote, listNotes } from "../../../../services/members.js";

// Staff notes on a member — GET the thread, POST a new note. Admin-only.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json({ notes: await listNotes(locals.actor, params.id ?? "") });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { body?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const text = typeof body.body === "string" ? body.body : "";
  const author = locals.member?.name || "Staff";
  const note = await addNote(locals.actor, params.id ?? "", text, author);
  if (!note) return Response.json({ error: "empty or invalid" }, { status: 400 });
  return Response.json({ note });
});
