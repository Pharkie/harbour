import type { APIRoute } from "astro";

import { addAdminItem, CPD_EVIDENCE_TYPES, MAX_CPD_EVIDENCE_BYTES } from "../../../../services/accreditation.js";
import { assertCan, jsonRoute } from "../../../../services/authz.js";

// Registration Officer adds a private note, or a member-visible item (a
// description + optional attached file), to a renewal submission. Multipart so a
// file can ride along. The UKCP file's editors only, enforced in the service.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  // Before the body: `addAdminItem` asserts the same thing, but only after the
  // attachment has been read out of a request nobody has been authorised to make.
  assertCan(locals.actor, "person.ukcp-file", "edit");
  const form = await request.formData().catch(() => null);
  const body = String(form?.get("body") ?? "").trim();
  if (!body) return Response.json({ error: "A note is required" }, { status: 400 });
  const visibleToMember = String(form?.get("visibleToMember") ?? "") === "true";
  const f = form?.get("file");
  // Validate the file here (not silently in the service) so a bad upload can't
  // look like a successful "filed the certificate".
  if (f instanceof File && f.size > 0) {
    if (!CPD_EVIDENCE_TYPES.includes(f.type)) return Response.json({ error: `Use a PDF or image (${CPD_EVIDENCE_TYPES.join(", ")}).` }, { status: 400 });
    if (f.size > MAX_CPD_EVIDENCE_BYTES) return Response.json({ error: `File is over ${Math.round(MAX_CPD_EVIDENCE_BYTES / 1024 / 1024)}MB.` }, { status: 400 });
  }
  const file = f instanceof File && f.size > 0 ? { bytes: new Uint8Array(await f.arrayBuffer()), mime: f.type, filename: f.name } : undefined;
  const submission = await addAdminItem(locals.actor, params.id ?? "", { visibleToMember, body, file });
  if (!submission) return Response.json({ error: "Submission not found" }, { status: 404 });
  return Response.json({ submission });
});
