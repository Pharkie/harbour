import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { assertEventsChange } from "../../../../services/event-access.js";
import { personCardFor } from "../../../../services/event-people.js";
import { roleCan } from "../../../../lib/capabilities.js";

// A person's speaker card for the event editor, the moment they are picked as
// a speaker or host: their paragraph, speaker photo and whether they have a
// profile photo (services/event-people.ts, `personCardFor`). Staff who write
// events across the board: a Conference organiser reaches nothing of People
// beyond the lookup row, so their editor starts the card empty and leaves the
// person's paragraph untouched unless they type one (EventDetail's saveDetails).
export const prerender = false;

export const GET: APIRoute = async ({ params, locals }) => {
  try {
    assertEventsChange(locals.actor);
    // Events across the board, not a conference-only grant.
    if (!locals.actor || !roleCan(locals.actor, "events", "write")) return Response.json({ error: "Not allowed" }, { status: 403 });
    const card = await personCardFor(params.id ?? "");
    if (!card) return Response.json({ error: "No such person" }, { status: 404 });
    return Response.json({ card });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
