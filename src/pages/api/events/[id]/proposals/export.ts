import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { exportProposalsCsv } from "../../../../../services/event-proposals.js";
import { contentDisposition } from "../../../../../lib/content-disposition.js";

// An event's proposals as a CSV, one row each with every answer. POST, like
// the attendee list: it writes an audit line, and the bytes and the line are
// one operation (src/admin/download.ts). The reviewers only.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => {
  const out = await exportProposalsCsv(locals.actor, params.id ?? "");
  return new Response(out.csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": contentDisposition("attachment", out.filename),
    },
  });
});
