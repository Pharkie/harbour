import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { recordingSaleState, sellRecording, setRecordingPrices, stopSellingRecording } from "../../../../services/event-recording-sales.js";

// An event's recording on sale, for the editor's Recordings section. GET reads
// the state (events:read); POST is the one click that puts it on sale, PUT
// changes the two prices, DELETE takes it off sale (events:write). The gates
// are in the service; this only carries JSON across the process boundary.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => Response.json(await recordingSaleState(locals.actor, params.id ?? "")));

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => {
  await sellRecording(locals.actor, params.id ?? "");
  return Response.json(await recordingSaleState(locals.actor, params.id ?? ""));
});

export const PUT: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { pricePennies?: unknown; memberPricePennies?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  await setRecordingPrices(locals.actor, params.id ?? "", { pricePennies: body.pricePennies, memberPricePennies: body.memberPricePennies });
  return Response.json(await recordingSaleState(locals.actor, params.id ?? ""));
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  await stopSellingRecording(locals.actor, params.id ?? "");
  return Response.json(await recordingSaleState(locals.actor, params.id ?? ""));
});
