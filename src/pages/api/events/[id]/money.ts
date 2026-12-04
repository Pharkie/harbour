import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { getEventMoney } from "../../../../services/event-money.js";

// What one event has taken: the two totals in the record's rail and the ledger
// under them (§101, kept by §147). Tickets and the donations invited alongside
// them, which are separate contributions. Events (read).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const money = await getEventMoney(locals.actor, params.id ?? "");
  return Response.json(money);
});
