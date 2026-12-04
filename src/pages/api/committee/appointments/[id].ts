import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { deleteAppointment, updateAppointment } from "../../../../services/committee.js";

// Update (re-link / rename) or remove one committee appointment.
export const prerender = false;

export const PATCH: APIRoute = async ({ params, request, locals }) => {
  let body: { memberId?: string | null; displayName?: string | null; termStart?: string | null; termEnd?: string | null; position?: number };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  try {
    const ok = await updateAppointment(locals.actor, params.id ?? "", body);
    if (!ok) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};

export const DELETE: APIRoute = async ({ params, locals }) => {
  try {
    const ok = await deleteAppointment(locals.actor, params.id ?? "");
    if (!ok) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
