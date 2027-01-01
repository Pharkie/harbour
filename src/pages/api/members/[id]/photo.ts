import type { APIRoute } from "astro";

import { largeAddress, PHOTO_MAX_BYTES } from "../../../../lib/large-pictures.js";
import { safeNextPath } from "../../../../lib/safe-redirect.js";
import { assertSignedIn, errorStatus, isStaff, ServiceError } from "../../../../services/authz.js";
import { getMemberPhoto, photoRefusal, removeMemberPhoto, uploadMemberPhoto } from "../../../../services/members.js";
import { getObject } from "../../../../services/storage.js";
import { allowDirectoryHit, isVerifiedCrawler } from "../../../../services/directory-rate.js";
import { clientIp } from "../../../../services/rate-limit.js";

// Member headshot. GET serves the bytes (public when the member is in the
// directory — the photo is gated exactly like the rest of the profile — else
// staff/self only). POST uploads/replaces (multipart, staff); DELETE removes.
export const prerender = false;

export const GET: APIRoute = async ({ params, locals, request, clientAddress, url, redirect }) => {
  // Per-visitor limit (services/directory-rate.ts), sized so browsing never meets it.
  if (!(await allowDirectoryHit("photo", clientIp(request, clientAddress), isStaff(locals.actor) || isVerifiedCrawler(request, clientAddress)))) {
    return new Response("Too many requests", { status: 429 });
  }
  const photo = await getMemberPhoto(locals.actor, params.id ?? "");
  if (!photo) return new Response("Not found", { status: 404 });
  const body = await getObject(photo.key);
  if (!body) return new Response("File unavailable", { status: 404 });
  const large = largeAddress(url, `/api/members/${params.id}/photo`, body.byteLength, PHOTO_MAX_BYTES);
  if (large) return redirect(large, 302);
  // Cast: TS 5.7's Uint8Array<ArrayBufferLike> isn't structurally BodyInit, but it is at runtime.
  return new Response(body as unknown as BodyInit, {
    headers: {
      "content-type": photo.mime,
      // A public-facing photo (directory opt-in / committee) is the same bytes for
      // everyone, so it can be shared-cached for an hour (directory pages request
      // ~200 of these). A staff/self-only photo stays private + short — visibility
      // depends on who's asking. Either way a replaced photo refreshes within the hour.
      "cache-control": photo.public ? "public, max-age=3600" : "private, max-age=300",
    },
  });
};

const REASON_STATUS: Record<string, number> = { not_found: 404, bad_type: 415, too_big: 413, storage: 502 };

// The admin SPA posts and reads JSON; the account page posts a plain HTML form
// (works without JS) with a `next` field and gets a 303 back to it with
// ?photo=ok / ?photo=<reason code>, which the page turns into its sentence
// (`photoRefusal`). `action=remove` makes the same form remove (forms can't
// send DELETE).
export const POST: APIRoute = async ({ params, request, locals, redirect }) => {
  const fail = (next: string | null, reason: string, status: number, message = photoRefusal(reason)) =>
    next ? redirect(`${next}?photo=${encodeURIComponent(reason)}`, 303) : Response.json({ error: message }, { status });
  let next: string | null = null;
  try {
    // 🛑 BEFORE THE BODY, and only this weak. A member may replace their own
    // photograph and staff may replace anyone's, so the real decision needs
    // `params.id` against the actor and lives in `uploadMemberPhoto` — but an
    // anonymous caller is refusable from the session alone, and refusing them
    // here saves reading the upload. `next` is still null at this point, so an
    // anonymous post gets a 403 rather than a redirect carrying the message;
    // reaching this route at all without a session means a hand-made request.
    assertSignedIn(locals.actor);
    const form = await request.formData().catch(() => null);
    const rawNext = form?.get("next");
    // Same-site paths only — `next` must never become an open redirect.
    next = safeNextPath(rawNext);

    if (form?.get("action") === "remove") {
      const removed = await removeMemberPhoto(locals.actor, params.id ?? "");
      if (removed !== "removed") return removed === "storage" ? fail(next, "storage_remove", 502) : fail(next, "no_photo", 404);
      return next ? redirect(`${next}?photo=ok`, 303) : Response.json({ ok: true });
    }

    const file = form?.get("photo");
    if (!(file instanceof File) || file.size === 0) return fail(next, "no_file", 400);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const r = await uploadMemberPhoto(locals.actor, params.id ?? "", bytes, file.type);
    if (!r.ok) return fail(next, r.reason, REASON_STATUS[r.reason] ?? 400);
    return next ? redirect(`${next}?photo=ok`, 303) : Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return fail(next, err.code, errorStatus(err.code), err.message);
    throw err;
  }
};

export const DELETE: APIRoute = async ({ params, locals }) => {
  try {
    const removed = await removeMemberPhoto(locals.actor, params.id ?? "");
    if (removed === "storage") return Response.json({ error: photoRefusal("storage_remove") }, { status: 502 });
    if (removed === "none") return Response.json({ error: "No photo to remove" }, { status: 404 });
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
