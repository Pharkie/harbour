import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../services/authz.js";
import { deleteInstitution, updateInstitution } from "../../../services/affiliations.js";

// Rename / activate / reorder (PATCH) or remove (DELETE) one institution.
export const prerender = false;

export const PATCH: APIRoute = async ({ params, request, locals }) => {
  let body: { name?: string; active?: boolean; position?: number; approved?: boolean };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  try {
    const ok = await updateInstitution(locals.actor, params.id ?? "", body);
    if (!ok) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};

export const DELETE: APIRoute = async ({ params, locals }) => {
  try {
    const ok = await deleteInstitution(locals.actor, params.id ?? "");
    if (!ok) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
