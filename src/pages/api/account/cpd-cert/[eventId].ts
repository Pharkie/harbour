import type { APIRoute } from "astro";

import { getLinkedCertFile, getOwnCertFile } from "../../../../services/cpd-certificates.js";
import { contentDisposition } from "../../../../lib/content-disposition.js";

// Download a Certificate of Attendance for an attended CPD event. Generated
// on demand (never stored). Two ways in, one document:
//   - signed in: YOUR certificate, gated to your own attendance;
//   - `?m=<person>&t=<signature>`: the link a certificate email carries to
//     somebody who cannot sign in (a contact with no password), signed for
//     that person and this event (services/cpd-certificates.ts certificateLink).
// Not attended, not signed, or signed for someone else → 404.
export const prerender = false;

export const GET: APIRoute = async ({ params, locals, url }) => {
  const person = url.searchParams.get("m");
  const signature = url.searchParams.get("t");
  const pdf =
    person && signature
      ? await getLinkedCertFile(params.eventId ?? "", person, signature)
      : await getOwnCertFile(locals.actor, params.eventId ?? "");
  if (!pdf) return new Response("Not found", { status: 404 });
  // Cast: TS's Uint8Array isn't structurally BodyInit, but it is at runtime.
  return new Response(pdf as unknown as BodyInit, {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": contentDisposition("inline", "cpd-certificate.pdf"),
      "cache-control": "private, no-store",
    },
  });
};
