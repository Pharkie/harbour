import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { assertEventAccess } from "../../../../services/event-access.js";
import { EVENT_ATTACHMENT_TYPES, MAX_EVENT_ATTACHMENT_BYTES, uploadEventAttachment } from "../../../../services/events.js";

// Upload a file against an event (multipart, field "file"), with write access
// to the event. Returns the attachment's metadata; the editor adds it to the
// event's list and saves it on the next PATCH (so the bytes exist before the
// row references them).
export const prerender = false;

const REASON: Record<string, string> = {
  not_found: "Event not found.",
  bad_type: `Use a PDF, Word document or image (${EVENT_ATTACHMENT_TYPES.join(", ")}).`,
  too_big: `File is over ${Math.round(MAX_EVENT_ATTACHMENT_BYTES / 1024 / 1024)}MB.`,
  storage: "Storage write failed — please try again.",
};

export const POST: APIRoute = jsonRoute(async ({ params, locals, request }) => {
  // Before the body: `uploadEventAttachment` asserts the same thing 15 MB later.
  await assertEventAccess(locals.actor, params.id ?? "", "write");
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) return Response.json({ error: "No file provided" }, { status: 400 });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const res = await uploadEventAttachment(locals.actor, params.id ?? "", bytes, file.type, file.name);
  if (!res.ok) return Response.json({ error: REASON[res.reason] ?? "Upload failed." }, { status: 400 });
  return Response.json({ attachment: res.attachment });
});
