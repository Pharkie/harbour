import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { addQuestion, reorderQuestions } from "../../../../services/forms.js";
import type { QuestionInput } from "../../../../lib/forms.js";

// Add a question to a form (POST), or put its questions in a new order (PUT).
// Both answer with the whole form, as the builder draws it.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => null)) as QuestionInput | null;
  if (!body || typeof body !== "object") return Response.json({ error: "invalid JSON" }, { status: 400 });
  const form = await addQuestion(locals.actor, params.id ?? "", body);
  return Response.json({ form }, { status: 201 });
});

// PUT, because it REPLACES the order: every current question id, in the order
// they should read — never a pair of positions (see ReorderableList).
export const PUT: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => null)) as { ids?: unknown } | null;
  if (!body || !Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) {
    return Response.json({ error: "Send `ids`: every question id, in the order they should read." }, { status: 400 });
  }
  return Response.json({ form: await reorderQuestions(locals.actor, params.id ?? "", body.ids as string[]) });
});
