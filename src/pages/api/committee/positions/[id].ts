import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { deletePosition, updatePosition } from "../../../../services/committee.js";

// Update / delete one committee position.
export const prerender = false;

export const PATCH: APIRoute = async ({ params, request, locals }) => {
  let body: { title?: string; grouping?: string; mailbox?: string | null; position?: number; active?: boolean };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  try {
    const ok = await updatePosition(locals.actor, params.id ?? "", body);
    if (!ok) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};

export const DELETE: APIRoute = async ({ params, locals }) => {
  try {
    const ok = await deletePosition(locals.actor, params.id ?? "");
    if (!ok) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
