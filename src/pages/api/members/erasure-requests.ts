import type { APIRoute } from "astro";


import { jsonRoute } from "../../../services/authz.js";
import { openErasureRequests } from "../../../services/erasure-requests.js";

// Every OPEN erasure request — the due chip in People.
//
// One request for the whole list rather than one per row: People renders ~1,100
// rows and a per-row fetch would be a thousand round trips to decorate a handful
// of them.
//
// `unattached` carries the requests whose person has been ERASED but whose
// request nobody has recorded as discharged. They have no row to decorate and
// are the reason this isn't just a member-keyed map: dropping them made an
// undischarged obligation disappear from the count the moment the erasure ran.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const { byMember, unattached, openCount, overdueCount } = await openErasureRequests(locals.actor);
  return Response.json({ open: Object.fromEntries(byMember), unattached, openCount, overdueCount });
});
