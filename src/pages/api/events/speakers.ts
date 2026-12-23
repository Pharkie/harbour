import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { addNewSpeaker } from "../../../services/event-new-speaker.js";

// The event editor's "Add <name> as a new speaker" (services/event-new-speaker.ts).
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { name?: unknown; email?: unknown; eventId?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  return Response.json(await addNewSpeaker(locals.actor, body ?? {}));
});
