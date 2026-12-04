import type { APIRoute } from "astro";

import { getEventAttachment } from "../../../../../services/events.js";
import { getObject } from "../../../../../services/storage.js";
import { contentDisposition } from "../../../../../lib/content-disposition.js";

// Serve an event attachment (public — event pages are public). The file name is
// looked up on the event's own attachment list, so the route can only ever
// stream that event's files (never an arbitrary storage key), and the type is
// the service's, from the key's extension.
//
// A picture shows in the tab; anything else downloads. `nosniff` holds the
// browser to the stated type, and the CSP gives whatever does render an opaque
// origin with nothing to run (middleware.ts adds no script rule to an API
// response).
export const prerender = false;

const ATTACHMENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export const GET: APIRoute = async ({ params }) => {
  const id = params.id ?? "";
  const file = (params.file ?? "").replace(/[/\\]/g, ""); // basename only — no path traversal
  if (!file) return new Response("Not found", { status: 404 });
  const att = await getEventAttachment(id, file);
  if (!att) return new Response("Not found", { status: 404 });
  const body = await getObject(att.key);
  if (!body) return new Response("File unavailable", { status: 404 });
  const disposition = att.mime.startsWith("image/") ? "inline" : "attachment";
  // Cast: TS's Uint8Array isn't structurally BodyInit, but it is at runtime.
  return new Response(body as unknown as BodyInit, {
    headers: {
      "content-type": att.mime,
      "content-disposition": contentDisposition(disposition, att.name, "attachment"),
      "x-content-type-options": "nosniff",
      "content-security-policy": ATTACHMENT_CSP,
      "cache-control": "public, max-age=3600",
    },
  });
};
