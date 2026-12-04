import type { APIRoute } from "astro";

import { listSupervisionConfirmationsGiven } from "../../../../services/accreditation.js";
import { jsonRoute } from "../../../../services/authz.js";

// The supervision confirmations this member has given, from the emailed link:
// each one a sign-off (whose hours, which period, when), not a record of who
// supervises whom. The UKCP file (`person.ukcp-file`), enforced in the service,
// the same as every accreditation panel on the record.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json({ confirmations: await listSupervisionConfirmationsGiven(locals.actor, params.id ?? "") });
});
