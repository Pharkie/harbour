import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../services/authz.js";
import { giftAidSchedule } from "../../../services/gift-aid.js";
import { contentDisposition } from "../../../lib/content-disposition.js";

// HMRC's Gift Aid donations schedule as a CSV, built server-side so the file
// and its Activity line are one operation (services/gift-aid.ts). POST, as the
// other exports are.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { upTo?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    throw new ServiceError("invalid", "Expected a JSON body.");
  }
  const { csv, filename } = await giftAidSchedule(locals.actor, typeof body.upTo === "string" ? body.upTo : "");
  return new Response(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": contentDisposition("attachment", filename) },
  });
});
