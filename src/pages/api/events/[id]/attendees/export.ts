import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../../services/authz.js";
import { exportEventAttendees } from "../../../../../services/event-attendees.js";
import { contentDisposition } from "../../../../../lib/content-disposition.js";

// One event's attendee list as a CSV.
//
// 🛑 POST, NOT GET, AND NOT A LINK. An export of personal data writes an
// Activity line, and the bytes and the line have to be the same server
// operation or "who took the attendee list" has no answer (src/admin/download.ts).
// A GET is also something a browser will happily prefetch, which would file an
// export nobody asked for.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ locals, params }) => {
  const out = await exportEventAttendees(locals.actor, params.id ?? "");
  if (!out) throw new ServiceError("not_found", "Event not found");
  return new Response(out.csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      // The filename is decided here and read back off the header by the
      // client, so the name and the contents come from one place.
      "content-disposition": contentDisposition("attachment", out.filename),
    },
  });
});
