import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../../../services/authz.js";
import { proposalFile } from "../../../../../../services/event-proposals.js";
import { contentDisposition } from "../../../../../../lib/content-disposition.js";

// One file from a proposal's answers, `?key=forms/<form>/<uuid>.<ext>`, as a
// download under the name it was sent with. The reviewers only, and only a key
// the proposal's own answers name (the service checks both).
export const prerender = false;

export const GET: APIRoute = async ({ params, url, locals }) => {
  try {
    const f = await proposalFile(locals.actor, params.id ?? "", params.proposalId ?? "", url.searchParams.get("key") ?? "");
    return new Response(f.body, {
      headers: {
        "content-length": String(f.size),
        "content-type": f.type || "application/octet-stream",
        "content-disposition": contentDisposition("attachment", f.name),
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
