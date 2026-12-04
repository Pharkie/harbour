import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { exportPortableDatabase } from "../../../services/portable-export.js";
import { consume } from "../../../services/rate-limit.js";
import { contentDisposition } from "../../../lib/content-disposition.js";

// The whole membership, as a portable archive. docs/data-export.md.
//
// POST rather than GET, deliberately, even though it reads nothing: a GET is a
// URL, and a URL to the entire membership database is a thing that lands in
// browser history, a shared bookmark, a referrer header or a chat message. It
// also means the confidential tick cannot be flipped by editing a query string
// somebody else pasted.
//
// Authorization is enforced in the service (assertSuperadmin), not here — same
// as every other export. This route validates, sets headers and gets out of the
// way.
export const prerender = false;

// One request returns the entire membership, so an unlimited endpoint means a
// compromised superadmin session can exfiltrate it as many times as it likes,
// as fast as it likes, and every attempt looks like the last. The limit is not
// really about load: it is about making bulk extraction leave a mark. Six an
// hour is far above any honest use — an export takes seconds and nobody needs a
// seventh — and keyed per ACTOR rather than per IP, because the thing being
// rationed is the account's authority, not the network it came from.
const EXPORT_LIMIT = 6;
const EXPORT_WINDOW = 60 * 60;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  // After authz would be tidier, but the service is what asserts superadmin, so
  // the only place to sit is here. An unauthenticated caller is refused by the
  // service a line later and has cost itself one slot on its own key, which is
  // the right way round.
  const actorKey = `export-db:${locals.actor?.id ?? "anonymous"}`;
  if (!(await consume(actorKey, EXPORT_LIMIT, EXPORT_WINDOW))) {
    return new Response(JSON.stringify({ error: "Too many exports. Try again in an hour." }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(EXPORT_WINDOW) },
    });
  }

  let body: { includeConfidential?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    // An absent or unparseable body means the safe default: no confidential
    // sections. Never the other way round.
    body = {};
  }

  const file = await exportPortableDatabase(locals.actor, {
    includeConfidential: body.includeConfidential === true,
  });

  // Copied into a fresh ArrayBuffer: a Uint8Array view is not a BodyInit, and
  // passing the underlying buffer directly would send the whole allocation
  // rather than the view's slice of it.
  const zipBody = file.bytes.slice().buffer as ArrayBuffer;

  return new Response(zipBody, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": contentDisposition("attachment", file.filename),
      // Every member's personal data in one file — it must not sit in any
      // shared cache, and the browser should not keep it either.
      "cache-control": "no-store, no-cache, must-revalidate",
      "content-length": String(file.bytes.byteLength),
    },
  });
});
