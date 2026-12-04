import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { removeQuestion, updateQuestion } from "../../../../../services/forms.js";
import type { QuestionInput } from "../../../../../lib/forms.js";

// Change one question (PATCH), or take it off the form (DELETE). A question
// with answers is archived rather than deleted; the answer says which.
export const prerender = false;

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => null)) as QuestionInput | null;
  if (!body || typeof body !== "object") return Response.json({ error: "invalid JSON" }, { status: 400 });
  return Response.json({ form: await updateQuestion(locals.actor, params.id ?? "", params.questionId ?? "", body) });
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json(await removeQuestion(locals.actor, params.id ?? "", params.questionId ?? ""));
});
