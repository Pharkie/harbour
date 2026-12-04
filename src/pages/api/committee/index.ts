import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../services/authz.js";
import { createPosition, listCommitteeForAdmin } from "../../../services/committee.js";

// Admin committee manager: list all positions + appointments, and create a
// position. People at View to list, People at Edit to change (in the service).
export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  try {
    const positions = await listCommitteeForAdmin(locals.actor);
    return Response.json({ positions });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};

export const POST: APIRoute = async ({ request, locals }) => {
  let body: { title?: string; grouping?: string; mailbox?: string | null };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  try {
    const created = await createPosition(locals.actor, { title: body.title ?? "", grouping: body.grouping, mailbox: body.mailbox });
    return Response.json(created, { status: 201 });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
