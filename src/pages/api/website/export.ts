import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../services/authz.js";
import { exportWebsite } from "../../../services/site-export.js";
import { contentDisposition } from "../../../lib/content-disposition.js";

// The website as files: every page as HTML, every image and document as itself.
// The off-ramp docs/website-editing.md owes for moving the site's words out of
// the git repository. Not jsonRoute — this answers with a zip.
export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  try {
    const { filename, bytes } = await exportWebsite(locals.actor);
    // Cast: TS 5.7's Uint8Array<ArrayBufferLike> isn't structurally BodyInit, but it is at runtime.
    return new Response(bytes as unknown as BodyInit, {
      headers: {
        "content-type": "application/zip",
        "content-disposition": contentDisposition("attachment", filename),
      },
    });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
