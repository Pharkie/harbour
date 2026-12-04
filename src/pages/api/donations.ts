import type { APIRoute } from "astro";

import { jsonRoute } from "../../services/authz.js";
import { listContributions, listContributionsForPerson } from "../../services/donations.js";

// The money list's rows — EVERY payment, not only donations. Read-only.
//
// 🛑 The route keeps its name and the payload does not. `/api/donations` is the
// `donations` SECTION's endpoint (that is the capability key, and it guards the
// Sales report too), and the page it feeds is at `/admin/donations`, which the
// member record and the Sales report's drill-through link to — a URL is not
// copy. The SCREEN is one money list with a kind filter, so the payload key
// says `contributions`, because that is what it holds.
//
// No total here: the one total is computed in the browser from these rows via
// `netPennies`, because it has to follow the filter.
//
// `?member=<id>` answers that one person's rows only, for a role that reads a
// person's money on their record without the whole list (the Membership
// secretary, arriving from the record's totals).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ url, locals }) => {
  const member = url.searchParams.get("member");
  const contributions = member ? await listContributionsForPerson(locals.actor, member) : await listContributions(locals.actor);
  return Response.json({ contributions });
});
