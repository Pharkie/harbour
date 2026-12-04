import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../services/authz.js";
import { exportMemberRecord } from "../../../../services/member-export.js";
import { contentDisposition } from "../../../../lib/content-disposition.js";

// Download one person's whole record (design Rev B §24, §32).
//
// Serves the file directly rather than returning JSON for the browser to
// assemble, so the bytes and their Activity line are one operation, as with the
// People CSV in services/exports.ts. An export nobody can avoid recording is
// the point.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const file = await exportMemberRecord(locals.actor, params.id ?? "");
  if (!file) throw new ServiceError("not_found", "No such person.");
  return new Response(file.json, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": contentDisposition("attachment", file.filename),
      // A copy of somebody's record must not sit in a shared cache.
      "cache-control": "no-store",
    },
  });
});
