import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { getIssueUsage, parseUsageBeacon, recordUsageBeacon } from "../../../../../services/journal-stats.js";

// One issue's last-12-months usage (its articles' reads + its own full-issue PDF
// downloads) — the issue editor's inline line. Journal section.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const usage = await getIssueUsage(locals.actor, params.id ?? "");
  if (!usage) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ usage });
});

// The issue page's beacon (docs/journal-stats.md, "What counts"): the page's
// hoisted script sends `<view|download> <token>` with navigator.sendBeacon, and
// only a genuine, unspent token from a browser that is not a bot counts.
// Public: a signed-out reader's page sends it too (lib/public-api.ts).
// Same-origin only, by Astro's CSRF origin check, which a sendBeacon from our
// own page passes. 204 whatever happened: the page never reads the answer, and
// a bot learns nothing from it.
export const POST: APIRoute = async ({ params, request, locals }) => {
  const body = parseUsageBeacon((await request.text()).slice(0, 1000));
  if (body) {
    void recordUsageBeacon({ kind: "issue", id: params.id ?? "" }, body, locals.actor, request.headers.get("user-agent")).catch((err) =>
      console.error("[journal-stats] beacon failed:", err),
    );
  }
  return new Response(null, { status: 204 });
};
