import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { assertEventsChange } from "../../../../services/event-access.js";
import { largeAddress, PHOTO_MAX_BYTES } from "../../../../lib/large-pictures.js";
import { getObject } from "../../../../services/storage.js";
import { getSpeakerPhoto, removeSpeakerPhoto, uploadSpeakerPhoto, copyProfileToSpeakerPhoto } from "../../../../services/speaker-photo.js";
import { allowDirectoryHit, isVerifiedCrawler } from "../../../../services/directory-rate.js";
import { clientIp } from "../../../../services/rate-limit.js";
import { isStaff } from "../../../../services/authz.js";

// A person's speaker photo: the one an event bills them with, never their
// profile photo (services/speaker-photo.ts). GET serves it; POST (multipart,
// field `photo`) uploads or replaces, or with `from=profile` copies the profile
// photo on a permission confirmation; DELETE removes. Staff who write events.
export const prerender = false;

export const GET: APIRoute = async ({ params, locals, request, clientAddress, url, redirect }) => {
  if (!(await allowDirectoryHit("photo", clientIp(request, clientAddress), isStaff(locals.actor) || isVerifiedCrawler(request, clientAddress)))) {
    return new Response("Too many requests", { status: 429 });
  }
  const photo = await getSpeakerPhoto(locals.actor, params.id ?? "");
  if (!photo) return new Response("Not found", { status: 404 });
  const body = await getObject(photo.key);
  if (!body) return new Response("File unavailable", { status: 404 });
  const large = largeAddress(url, `/api/members/${params.id}/speaker-photo`, body.byteLength, PHOTO_MAX_BYTES);
  if (large) return redirect(large, 302);
  return new Response(body as unknown as BodyInit, {
    headers: { "content-type": photo.mime, "cache-control": photo.public ? "public, max-age=300" : "private, max-age=60" },
  });
};

const REASON_STATUS: Record<string, number> = { not_found: 404, bad_type: 415, too_big: 413, storage: 502, no_profile_photo: 404, no_permission: 400 };
const REASON_TEXT: Record<string, string> = {
  not_found: "No such person",
  bad_type: "Use a JPEG, PNG or WebP photo",
  too_big: "That photo is too big",
  storage: "The photo could not be saved",
  no_profile_photo: "They have no profile photo",
  no_permission: "Confirm you have their permission first",
};

export const POST: APIRoute = async ({ params, request, locals }) => {
  try {
    assertEventsChange(locals.actor);
    const form = await request.formData().catch(() => null);
    // `from=profile`: a copy of their profile photo, with `permission=confirmed`.
    const r =
      form?.get("from") === "profile"
        ? await copyProfileToSpeakerPhoto(locals.actor, params.id ?? "", form.get("permission") === "confirmed", String(form.get("eventId") ?? "") || null)
        : await (async () => {
            const file = form?.get("photo");
            if (!(file instanceof File) || file.size === 0) return null;
            return uploadSpeakerPhoto(locals.actor, params.id ?? "", new Uint8Array(await file.arrayBuffer()), file.type);
          })();
    if (!r) return Response.json({ error: "Choose a photo first" }, { status: 400 });
    if (!r.ok) return Response.json({ error: REASON_TEXT[r.reason] ?? "Upload failed" }, { status: REASON_STATUS[r.reason] ?? 400 });
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};

export const DELETE: APIRoute = async ({ params, locals }) => {
  try {
    assertEventsChange(locals.actor);
    const r = await removeSpeakerPhoto(locals.actor, params.id ?? "");
    if (r === "none") return Response.json({ error: "No photo to remove" }, { status: 404 });
    if (r === "storage") return Response.json({ error: "The photo could not be removed" }, { status: 502 });
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
