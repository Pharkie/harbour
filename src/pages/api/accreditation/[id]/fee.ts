import type { APIRoute } from "astro";

import { payRegistrationFee } from "../../../../services/accreditation.js";
import { jsonRoute } from "../../../../services/authz.js";

// Record the £55 registration fee as paid (STUB for the Stripe Checkout flow —
// real payment + webhook lands with the project-wide Stripe work). Staff only.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => {
  const result = await payRegistrationFee(locals.actor, params.id ?? "");
  if (!result) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(result);
});
