import type { APIRoute } from "astro";


import { getInsuranceEvidenceFile } from "../../../../services/accreditation.js";
import { streamObject } from "../../../../services/storage.js";
import { contentDisposition } from "../../../../lib/content-disposition.js";

// Serve a submission's insurance certificate. Gated in the service to the member
// who owns it or staff (the Registration Officer reviewing). Inline so PDFs/images
// preview in the browser; the original filename rides along.
export const prerender = false;

export const GET: APIRoute = async ({ params, locals }) => {
  const file = await getInsuranceEvidenceFile(locals.actor, params.id ?? "");
  if (!file) return new Response("Not found", { status: 404 });
  const stored = await streamObject(file.key);
  if (!stored) return new Response("File unavailable", { status: 404 });
  return new Response(stored.body, {
    headers: {
      "content-length": String(stored.size),
      "content-type": file.mime,
      "content-disposition": contentDisposition("inline", file.name, "insurance-certificate"),
      "cache-control": "private, max-age=300",
    },
  });
};
