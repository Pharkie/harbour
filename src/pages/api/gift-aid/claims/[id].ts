import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { removeGiftAidClaim } from "../../../../services/gift-aid.js";

// Removing a Gift Aid claim recorded by mistake: its donations go back to
// still to claim (services/gift-aid.ts).
export const prerender = false;

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  await removeGiftAidClaim(locals.actor, params.id ?? "");
  return Response.json({ ok: true });
});
