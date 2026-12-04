import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { getSystemEmailPreview } from "../../../services/system-emails.js";

// Rendered preview HTML for one system email. Admin-only.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals, url }) => {
  const preview = await getSystemEmailPreview(locals.actor, params.key ?? "", { eventId: url.searchParams.get("eventId") ?? undefined });
  if (!preview) return Response.json({ error: "not found" }, { status: 404 });
  // no-store: per-session admin data — never let a browser/proxy cache it (a
  // stale 403 cached before sign-in would otherwise blank the preview iframe).
  return Response.json(preview, { headers: { "Cache-Control": "no-store" } });
});
