import type { APIRoute } from "astro";

import { listedMemberIdBySlug } from "../../../../services/directory.js";
import { recordWebsiteClick } from "../../../../services/directory-stats.js";
import { clientIp } from "../../../../services/rate-limit.js";

// Website click-through beacon: the public profile page fires this
// (navigator.sendBeacon) when a visitor follows one of the member's own website
// links. A click-through is not a page view, so Umami cannot see it and this is
// the only way to count one — see docs/directory-stats.md.
//
// 🛑 WHICH website is deliberately not recorded, and neither is who clicked.
// The member's question is "is my listing sending anyone to me"; a breakdown by
// URL answers a question nobody asked and starts describing individual visits.
//
// Public and unauthenticated. The service applies the same bot/staff/self
// filtering as the render-time capture, and a daily cap per visitor address. Same-origin only — Astro's CSRF origin
// check runs before this handler, which is what a sendBeacon from our own page
// satisfies and a cross-site forgery does not.
export const prerender = false;

export const POST: APIRoute = async ({ params, request, locals, clientAddress }) => {
  // Acknowledge immediately and count off the response path. `sendBeacon` never
  // reads the reply, so there is nothing to wait for.
  const slug = params.slug ?? "";
  const ip = clientIp(request, clientAddress);
  void listedMemberIdBySlug(slug)
    .then((memberId) => {
      if (memberId) return recordWebsiteClick(memberId, locals.actor, request.headers.get("user-agent"), ip);
    })
    // recordWebsiteClick swallows its own errors; the LOOKUP did not. An
    // unhandled rejection after the 204 is fatal under Node's defaults.
    .catch((err) => console.error("[directory-stats] click count failed:", err));
  return new Response(null, { status: 204 });
};
