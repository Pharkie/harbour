import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../../services/authz.js";
import { addAppointment } from "../../../../../services/committee.js";

// Add an appointment (a holder) to a committee position: a linked person (the
// service refuses a bare name).
export const prerender = false;

export const POST: APIRoute = async ({ params, request, locals }) => {
  let body: { memberId?: string | null; displayName?: string | null; termStart?: string | null; termEnd?: string | null };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  try {
    const created = await addAppointment(locals.actor, params.id ?? "", body);
    if (!created) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(created, { status: 201 });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
