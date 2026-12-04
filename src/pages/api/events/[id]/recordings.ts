import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { addRecording, listRecordingsForAdmin, type RecordingInput } from "../../../../services/event-recordings.js";
import { recordingSaleState } from "../../../../services/event-recording-sales.js";

// An event's recordings, for the editor. GET lists them all whatever their
// visibility (events:read); POST adds one (events:write). Both gates are in the
// service — this only carries JSON across the process boundary.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const recordings = await listRecordingsForAdmin(locals.actor, params.id ?? "");
  // Paid recording tickets, so the editor can warn before a change locks a buyer out.
  const { sold } = await recordingSaleState(locals.actor, params.id ?? "");
  return Response.json({ recordings, sold });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: RecordingInput;
  try {
    body = (await request.json()) as RecordingInput;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const recording = await addRecording(locals.actor, params.id ?? "", body);
  return Response.json({ recording });
});
