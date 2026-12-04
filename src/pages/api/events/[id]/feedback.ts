import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { ensureFeedbackForm, getFeedbackAdmin, updateFeedbackSettings } from "../../../../services/event-feedback.js";

// The event's feedback (services/event-feedback.ts): its settings and counts
// (GET), its form, made from the default questions if need be (POST), or a
// change to the settings (PATCH `{ anonymity?, letChoose?, emailEnabled?,
// sendAfterDays?, openDays? }`).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json(await getFeedbackAdmin(locals.actor, params.id ?? ""));
});

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json(await ensureFeedbackForm(locals.actor, params.id ?? ""));
});

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  return Response.json(
    await updateFeedbackSettings(locals.actor, params.id ?? "", {
      anonymity: body.anonymity,
      letChoose: body.letChoose,
      emailEnabled: body.emailEnabled,
      sendAfterDays: body.sendAfterDays,
      openDays: body.openDays,
    }),
  );
});
