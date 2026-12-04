import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { assertEventsChange } from "../../../services/event-access.js";
import { describePicture, listPictures, uploadPicture } from "../../../services/site-media.js";

// The picture library, for the event editor: list it, and add to it.
//
// 🛑 A SEPARATE ROUTE, THE SAME LIBRARY. The Website section's own
// /api/website/files needs `website` permission, and an events admin has none
// (lib/capabilities.ts), so an events admin cannot put a headshot on an event
// through it. The service takes the section as an argument for exactly this,
// and everything past the door is shared: one downscale, one pixel cap, one
// duplicate check, one place the bytes live.
//
// Pictures only, and no renaming, filing or deleting. Organising the library is
// the Website section's job. Describing a picture is not — see describePicture.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json({ images: await listPictures(locals.actor, "events") }));

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  // Before the body, and the SAME door `uploadPicture` uses for "events": an
  // events admin has no `website` permission, which is why this route exists,
  // and a Conference organiser passes the Events change gate too
  // (services/site-media.ts). Events at View lists pictures, never adds one.
  assertEventsChange(locals.actor);
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return Response.json({ error: "No file provided" }, { status: 400 });
  const alt = String(form.get("alt") ?? "").trim();
  const saved = await uploadPicture(locals.actor, "events", {
    bytes: new Uint8Array(await file.arrayBuffer()),
    mime: file.type,
    filename: file.name,
    // The description belongs to the picture, so the library keeps it and every
    // later use inherits it. Blank here is a picture nobody has described yet,
    // which the Files screen can then show as such.
    alt,
    // No folder named here on purpose: uploadPicture files it under the
    // section's own folder. Where a picture belongs in the tree after that is a
    // Files-screen decision, and an events admin cannot see that screen.
  });
  return Response.json(saved, { status: 201 });
});

/** Describe a picture already in the library. The description belongs to the
 *  picture, so this corrects it everywhere it appears. */
export const PATCH: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { id?: string; alt?: string };
  try {
    body = (await request.json()) as { id?: string; alt?: string };
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  return Response.json(await describePicture(locals.actor, "events", String(body.id ?? ""), String(body.alt ?? "")));
});
