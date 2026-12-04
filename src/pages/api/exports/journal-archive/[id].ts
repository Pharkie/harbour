import { createReadStream } from "node:fs";
import { Readable } from "node:stream";

import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { archiveBuildFile } from "../../../../services/journal-archive-build.js";
import { contentDisposition } from "../../../../lib/content-disposition.js";

// Downloading a built journal archive.
//
// 🛑 STREAMED FROM DISK, never read into memory. The file is around 626 MB; a
// readFile here would put all of it in the app process's heap to hand to a
// socket that is going to take minutes to drain it anyway.
//
// A GET, unlike every other export route here, and deliberately: this one has to
// behave like a file download — resumable, restartable, and survivable across a
// dropped connection — and a POST cannot be retried by a browser's download
// manager. What made a GET wrong for the catalogue export was that its URL
// produces the data; this URL produces a file that a superadmin already asked
// for, that expires on its own, and that is gated on every request.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const id = params.id ?? "";
  // Both the superadmin gate and the expiry are enforced in the service, on
  // every request — not trusted from whatever the UI last knew.
  const file = await archiveBuildFile(locals.actor, id);

  // Node's web stream IS a web stream at runtime; only the type packages disagree
  // about whose ReadableStream is the global one (@types/bun replaces the DOM's).
  // Hence `unknown` in the middle: an assertion, not a widening.
  const stream = Readable.toWeb(createReadStream(file.path)) as unknown as ReadableStream;
  return new Response(stream, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": contentDisposition("attachment", file.filename),
      "content-length": String(file.sizeBytes),
      "cache-control": "no-store, no-cache, must-revalidate",
    },
  });
});
