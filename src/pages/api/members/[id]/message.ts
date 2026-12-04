import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { directMessageTarget, sendDirectMessage } from "../../../../services/communications.js";

// A staff member's one-off note to ONE member, from the person record.
// GET  — who it would go to, and whether the address is sendable.
// POST — { from, subject, body }: send it and log it on the record.
// people:write, enforced in the service. Bulk email is still campaigns-only.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const target = await directMessageTarget(locals.actor, params.id ?? "");
  if (!target) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ target });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { from?: unknown; subject?: unknown; body?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const result = await sendDirectMessage(locals.actor, params.id ?? "", {
    from: typeof body.from === "string" ? body.from : "",
    subject: typeof body.subject === "string" ? body.subject : "",
    body: typeof body.body === "string" ? body.body : "",
  });
  if (!result.id) return Response.json({ error: result.detail ?? "The message couldn't be sent." }, { status: 502 });
  return Response.json({ result });
});
