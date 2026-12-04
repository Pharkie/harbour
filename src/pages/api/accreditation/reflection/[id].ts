import type { APIRoute } from "astro";


import { contentDisposition } from "../../../../lib/content-disposition.js";
import { getReflectionFile } from "../../../../services/reflection.js";

// A five-year re-accreditation's personal reflection as one file, to download:
// the Word or PDF file the member uploaded, or a PDF made from the text they
// typed. Gated in the service to the member who owns it or the UKCP file's
// readers (the Registration Officer). An attachment, so it saves as a file to
// forward, under its own name.
export const prerender = false;

export const GET: APIRoute = async ({ params, locals }) => {
  const file = await getReflectionFile(locals.actor, params.id ?? "");
  if (!file) return new Response("Not found", { status: 404 });
  return new Response(new Blob([new Uint8Array(file.bytes)]), {
    headers: {
      "content-type": file.mime,
      "content-disposition": contentDisposition("attachment", file.name, "reflection"),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
};
