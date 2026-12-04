import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../services/authz.js";
import { exportCampaignRecipients } from "../../../../services/campaigns.js";
import { contentDisposition } from "../../../../lib/content-disposition.js";

// One campaign's recipients as a CSV, built server-side so the file and its
// Activity line are one operation (services/campaigns.ts). POST with the ids
// of the recipients the page shows under its filter.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { ids?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    throw new ServiceError("invalid", "Expected a JSON body.");
  }
  const ids = Array.isArray(body.ids) ? body.ids.filter((v): v is string => typeof v === "string") : [];
  if (ids.length === 0) throw new ServiceError("invalid", "Nothing to export.");

  const { csv, filename } = await exportCampaignRecipients(locals.actor, params.id ?? "", ids);
  return new Response(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": contentDisposition("attachment", filename) },
  });
});
