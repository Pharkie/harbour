import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { getContribution } from "../../../services/donations.js";

// One payment's record — any kind, because the money list draws every kind and
// every row it draws has to open.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const contribution = await getContribution(locals.actor, params.id ?? "");
  if (!contribution) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ contribution });
});
