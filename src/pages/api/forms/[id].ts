import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { getFormForBuilder } from "../../../services/forms.js";

// A form as the builder shows it (services/forms.ts): its current questions,
// each with how many people have answered it.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json({ form: await getFormForBuilder(locals.actor, params.id ?? "") });
});
