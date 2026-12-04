import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { lookupPeople, peopleByIds } from "../../../services/people-lookup.js";

// The person pickers' search (services/people-lookup.ts): id, name, email and
// member or not, for anyone holding person.basic. Thin: the gate and the shape
// are the service's.
//
//   GET ?q=<at least two characters>[&limit=<1..20>]  → { people, total }
//   GET ?ids=<id>,<id>,…                               → { people }
//
// `ids` names people a screen already holds (a saved draft's recipients), so it
// can draw them without the People list.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals, url }) => {
  const ids = url.searchParams.get("ids");
  if (ids !== null) {
    const people = await peopleByIds(locals.actor, ids.split(",").map((s) => s.trim()).filter(Boolean));
    return Response.json({ people });
  }
  const limit = Number(url.searchParams.get("limit") ?? NaN);
  const result = await lookupPeople(locals.actor, url.searchParams.get("q") ?? "", Number.isFinite(limit) ? { limit } : {});
  return Response.json(result);
});
