import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { exportPostalList } from "../../../services/postal-list.js";
import { contentDisposition } from "../../../lib/content-disposition.js";

// The Circular's postal list as a CSV.
//
// POST, not GET, for the attendee list's reason (src/admin/download.ts): the
// file and its Activity line are one server operation, and a browser will
// prefetch a GET and file an export nobody asked for.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ locals }) => {
  const out = await exportPostalList(locals.actor);
  return new Response(out.csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": contentDisposition("attachment", out.filename),
    },
  });
});
