import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { assertLibraryUpload, replaceFile } from "../../../../../services/site-media.js";

// Put new bytes in the same file (multipart, field "file"): the correction of a
// past issue's PDF or cover. Its id, title, cover, folder and the pages that
// show it stay.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  // Before the body, as the upload route does: `replaceFile` asserts the file's
  // own folder once the whole upload is already in memory.
  assertLibraryUpload(locals.actor);
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return Response.json({ error: "No file provided" }, { status: 400 });
  return Response.json(await replaceFile(locals.actor, params.id!, { bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type, filename: file.name }));
});
