import type { APIRoute } from "astro";

import { assertSection, errorStatus, ServiceError } from "../../../services/authz.js";
import { createInstitution, listInstitutions, reorderInstitutions } from "../../../services/affiliations.js";

// Managed institutions: list (for the admin profile pickers + the Settings manager)
// and create (settings-write, enforced in the service). `?all=1` includes inactive.
// The list needs People at read, so retired institution names never reach
// anyone else or an anonymous caller. The public profile/directory read
// affiliations in-process via the service, not this route.
export const prerender = false;

export const GET: APIRoute = async ({ url, locals }) => {
  try {
    assertSection(locals.actor, "people", "read");
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
  const institutions = await listInstitutions({ includeInactive: url.searchParams.get("all") === "1" });
  return Response.json({ institutions });
};

export const POST: APIRoute = async ({ request, locals }) => {
  let body: { name?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  try {
    const created = await createInstitution(locals.actor, body.name ?? "");
    return Response.json(created, { status: 201 });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};

// PUT, because it REPLACES the order rather than swapping a pair: the manager
// sends every institution id in the order they should read. Two position
// PATCHes leave a pair sharing a number if the second fails, and a dragged row
// is not a pair exchanged.
export const PUT: APIRoute = async ({ request, locals }) => {
  const body = (await request.json().catch(() => null)) as { ids?: unknown } | null;
  if (!body || !Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) {
    return Response.json({ error: "Send `ids`: every institution id, in the order they should read." }, { status: 400 });
  }
  try {
    return Response.json({ institutions: await reorderInstitutions(locals.actor, body.ids as string[]) });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
