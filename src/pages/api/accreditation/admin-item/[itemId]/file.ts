import type { APIRoute } from "astro";


import { getAdminItemFile } from "../../../../../services/accreditation.js";
import { getObject } from "../../../../../services/storage.js";
import { contentDisposition } from "../../../../../lib/content-disposition.js";

// Serve an officer-attached file. Gated in the service: staff (people:write)
// always; the owning member only if the item is shared with them. Inline so
// PDFs/images preview; the original filename rides along.
export const prerender = false;

export const GET: APIRoute = async ({ params, locals }) => {
  const file = await getAdminItemFile(locals.actor, params.itemId ?? "");
  if (!file) return new Response("Not found", { status: 404 });
  const body = await getObject(file.key);
  if (!body) return new Response("File unavailable", { status: 404 });
  // Cast: TS's Uint8Array isn't structurally BodyInit, but it is at runtime.
  return new Response(body as unknown as BodyInit, {
    headers: {
      "content-type": file.mime,
      "content-disposition": contentDisposition("inline", file.name, "attachment"),
      "cache-control": "private, max-age=300",
    },
  });
};
