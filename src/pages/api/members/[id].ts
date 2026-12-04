import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { getMemberForAdmin, updateMember, type MemberUpdate } from "../../../services/members.js";

// A single member with all editable fields (profile + membership), for the
// admin record, and PATCH to update it. Admin-only (enforced in the service).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const member = await getMemberForAdmin(locals.actor, params.id ?? "");
  if (!member) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ member });
});

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: MemberUpdate;
  try {
    body = (await request.json()) as MemberUpdate;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const member = await updateMember(locals.actor, params.id ?? "", body);
  if (!member) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ member });
});
