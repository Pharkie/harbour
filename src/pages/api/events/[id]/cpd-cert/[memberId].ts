import type { APIRoute } from "astro";

import { ServiceError } from "../../../../../services/authz.js";
import { getCertFile } from "../../../../../services/cpd-certificates.js";
import { contentDisposition } from "../../../../../lib/content-disposition.js";

// Download a generated CPD certificate (admin verification). Events staff on
// this event only (the service checks).
export const prerender = false;

export const GET: APIRoute = async ({ params, locals }) => {
  try {
    const pdf = await getCertFile(locals.actor, params.id ?? "", params.memberId ?? "");
    if (!pdf) return new Response("Not found", { status: 404 });
    // Cast: TS's Uint8Array isn't structurally BodyInit, but it is at runtime.
    return new Response(pdf as unknown as BodyInit, {
      headers: { "content-type": "application/pdf", "content-disposition": contentDisposition("inline", "cpd-certificate.pdf"), "cache-control": "private, max-age=60" },
    });
  } catch (err) {
    if (err instanceof ServiceError && err.code === "forbidden") return new Response(err.message, { status: 403 });
    throw err;
  }
};
