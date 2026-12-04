import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { removeRecording, updateRecording, type RecordingInput } from "../../../../../services/event-recordings.js";

// One recording: edit or remove. Keyed by the recording's own id (it carries
// its event), mirroring reminders/[reminderId]. Events:write, enforced in the
// service.
export const prerender = false;

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: RecordingInput;
  try {
    body = (await request.json()) as RecordingInput;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const recording = await updateRecording(locals.actor, params.recordingId ?? "", body);
  return Response.json({ recording });
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const result = await removeRecording(locals.actor, params.recordingId ?? "");
  return Response.json(result, { status: result.ok ? 200 : 404 });
});
