import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../services/authz.js";
import { exportPayments } from "../../../services/donations.js";
import { contentDisposition } from "../../../lib/content-disposition.js";

// The money list's CSV, built server-side so the file and its Activity line
// are one operation (services/donations.ts). POST with the ids of the rows on
// screen, in their order: a filtered list can be thousands of ids.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { ids?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    throw new ServiceError("invalid", "Expected a JSON body.");
  }
  const ids = Array.isArray(body.ids) ? body.ids.filter((v): v is string => typeof v === "string") : [];
  if (ids.length === 0) throw new ServiceError("invalid", "Nothing to export.");

  const { csv, filename } = await exportPayments(locals.actor, ids);
  return new Response(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": contentDisposition("attachment", filename) },
  });
});
