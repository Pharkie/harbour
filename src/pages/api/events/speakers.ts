import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { addNewSpeaker } from "../../../services/event-new-speaker.js";
import { correctableSpeakerEmail, correctSpeakerEmail } from "../../../services/event-speaker-email.js";

// The event editor's "Add <name> as a new speaker" (services/event-new-speaker.ts),
// and that speaker's address corrected (services/event-speaker-email.ts).
export const prerender = false;

const body = async (request: Request): Promise<Record<string, unknown> | null> => {
  try {
    return ((await request.json()) ?? {}) as Record<string, unknown>;
  } catch {
    return null;
  }
};
const notJson = () => Response.json({ error: "invalid JSON" }, { status: 400 });

export const GET: APIRoute = jsonRoute(async ({ url, locals }) =>
  Response.json({ email: await correctableSpeakerEmail(locals.actor, url.searchParams.get("eventId") ?? "", url.searchParams.get("memberId") ?? "") }),
);

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  const input = await body(request);
  return input ? Response.json(await addNewSpeaker(locals.actor, input)) : notJson();
});

export const PATCH: APIRoute = jsonRoute(async ({ request, locals }) => {
  const input = await body(request);
  return input ? Response.json(await correctSpeakerEmail(locals.actor, input)) : notJson();
});
