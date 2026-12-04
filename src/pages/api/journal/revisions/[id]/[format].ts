import type { APIRoute } from "astro";

import { getRevisionGalley } from "../../../../../services/article-revisions.js";
import { assertSection, errorStatus, ServiceError } from "../../../../../services/authz.js";
import { contentDisposition } from "../../../../../lib/content-disposition.js";

// Download a superseded galley. Staff only: this is the record of what an
// article used to say, not something the public site offers.
// Not jsonRoute — this answers with the file — so the ServiceError catch is
// hand-rolled, same as api/website/export.ts: a signed-out probe should get a
// 401/403, not a 500 in the error log.
export const prerender = false;

export const GET: APIRoute = async ({ params, locals }) => {
  try {
    assertSection(locals.actor, "journal", "read");
    const got = await getRevisionGalley(locals.actor, params.id!, params.format!);
    if (!got) return new Response("Not found", { status: 404 });
    return new Response(new Blob([new Uint8Array(got.bytes)]), {
      headers: {
        "Content-Type": params.format === "pdf" ? "application/pdf" : params.format === "jats" ? "application/xml" : "text/html",
        "Content-Disposition": contentDisposition("attachment", got.filename),
      },
    });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
