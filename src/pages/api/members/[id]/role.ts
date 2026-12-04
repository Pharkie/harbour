import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { setMemberRole, setMemberRoles } from "../../../../services/members.js";

// Change a member's staff roles. Superadmin-only, last-superadmin-guarded (both
// enforced in the service). PATCH { roles } → the updated member record; an
// empty list takes their access away. { role } sets one role, as a page loaded
// before `roles` existed sends it.
export const prerender = false;

export const PATCH: APIRoute = async ({ params, request, locals }) => {
  let body: { role?: unknown; roles?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  try {
    const id = params.id ?? "";
    const member = Array.isArray(body.roles)
      ? await setMemberRoles(locals.actor, id, body.roles.map(String))
      : await setMemberRole(locals.actor, id, typeof body.role === "string" ? body.role : "");
    if (!member) return Response.json({ error: "not found or invalid role" }, { status: 404 });
    return Response.json({ member });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
