import type { APIRoute } from "astro";

import { verifyZoomWebhook, zoomUrlValidation } from "../../../lib/zoom-verify.js";
import { extensionSecret } from "../../../services/extensions.js";
import { applyZoomEvent, type ZoomWebhookEvent } from "../../../services/zoom-events.js";

// Zoom → here. Near-real-time meeting events for the Society's online events: the live
// attendee count behind "happening now", and the meeting.ended trigger that
// reconciles who actually attended (which drives CPD certificates).
//
// Trust is the Secret Token HMAC over the RAW body (fail-closed): an unsigned or
// forged request is rejected, so this is safe to expose before Zoom is switched on.
// The Secret Token is the Zoom add-on's ZOOM_WEBHOOK_SECRET credential: saved in
// Settings → Add-ons, or the env var of that name. Dormant until it is set —
// without it every request is refused, which is the correct posture for an
// endpoint that mutates state.
//
// See docs/zoom-integration.md.
export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  const secret = (await extensionSecret("zoom", "ZOOM_WEBHOOK_SECRET")) ?? undefined;
  // Read the body ONCE, as text: the signature covers the exact bytes Zoom sent,
  // so re-serialising parsed JSON would break verification.
  const raw = await request.text();

  if (
    !verifyZoomWebhook({
      secret,
      rawBody: raw,
      signature: request.headers.get("x-zm-signature"),
      timestamp: request.headers.get("x-zm-request-timestamp"),
    })
  ) {
    return new Response("bad signature", { status: 403 });
  }

  let body: ZoomWebhookEvent & { payload?: { plainToken?: string } };
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    return new Response("bad json", { status: 400 });
  }

  // The one-time handshake Zoom runs when you save the event subscription: echo
  // the plainToken plus its HMAC, or the subscription won't save.
  if (body.event === "endpoint.url_validation") {
    const plainToken = body.payload?.plainToken;
    if (!plainToken) return new Response("missing plainToken", { status: 400 });
    return Response.json(zoomUrlValidation(secret!, plainToken));
  }

  try {
    await applyZoomEvent(body);
  } catch (err) {
    // Swallow and 200: Zoom retries on a non-2xx, and a retry storm helps nobody
    // when the fault is ours. The attendance job is the real safety net.
    console.error("[zoom-webhook]", err);
  }
  return new Response("ok", { status: 200 });
};
