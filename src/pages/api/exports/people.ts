import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../services/authz.js";
import { exportPeople } from "../../../services/exports.js";
import { contentDisposition } from "../../../lib/content-disposition.js";

// Server-side people export. POST because a selection can be thousands of ids,
// which would exceed any sane URL length. The audit entry and the bytes are the same
// operation here, which is the whole point of moving it off the client.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { ids?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    throw new ServiceError("invalid", "Expected a JSON body.");
  }
  const ids = Array.isArray(body.ids) ? body.ids.filter((v): v is string => typeof v === "string") : [];
  if (ids.length === 0) throw new ServiceError("invalid", "Nothing selected to export.");

  const { csv, filename } = await exportPeople(locals.actor, ids);
  return new Response(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": contentDisposition("attachment", filename) },
  });
});
