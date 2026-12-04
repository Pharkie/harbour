import type { APIRoute } from "astro";

import { contentDisposition } from "../../../../../lib/content-disposition.js";
import { jsonRoute } from "../../../../../services/authz.js";
import { exportFeedbackCsv } from "../../../../../services/event-feedback.js";

// The event's feedback as a CSV, one row per response. POST, like the other
// exports: it writes an audit line, and the bytes and the line are one
// operation (src/admin/download.ts).
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => {
  const out = await exportFeedbackCsv(locals.actor, params.id ?? "");
  return new Response(out.csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": contentDisposition("attachment", out.filename),
    },
  });
});
