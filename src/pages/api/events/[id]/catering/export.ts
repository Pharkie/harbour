import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../../services/authz.js";
import { exportCateringList } from "../../../../../services/event-attendees.js";
import { contentDisposition } from "../../../../../lib/content-disposition.js";

// The catering list as a CSV. POST, as the attendee export: the bytes and the
// Activity line are one server operation (src/admin/download.ts).
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ locals, params }) => {
  const out = await exportCateringList(locals.actor, params.id ?? "");
  if (!out) throw new ServiceError("not_found", "Event not found");
  return new Response(out.csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": contentDisposition("attachment", out.filename) },
  });
});
