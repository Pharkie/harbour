import type { APIRoute } from "astro";

import { getSubmissionForMemberYear, ukcpFileHolder } from "../../../../../services/accreditation.js";
import { jsonRoute } from "../../../../../services/authz.js";

// One member's renewal for a specific registration year — the full review view
// the officer opens from the member's renewals list / the queue, with the name
// it belongs to (the Registration officer opens no People record to read it
// from). The UKCP file's readers only.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const year = Number(params.year);
  if (!Number.isInteger(year)) return Response.json({ error: "Bad year" }, { status: 400 });
  const id = params.id ?? "";
  const [submission, member] = await Promise.all([getSubmissionForMemberYear(locals.actor, id, year), ukcpFileHolder(locals.actor, id)]);
  return Response.json({ submission, member });
});
