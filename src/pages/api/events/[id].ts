import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { deleteBuyersLine } from "../../../lib/recording-sale.js";
import { deleteEvent, getEventForAdmin, updateEvent, type EventUpdate } from "../../../services/events.js";

// A single event with all editable fields (incl. ticket tiers), for the editor.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const event = await getEventForAdmin(locals.actor, params.id ?? "");
  if (!event) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ event });
});

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: EventUpdate;
  try {
    body = (await request.json()) as EventUpdate;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const event = await updateEvent(locals.actor, params.id ?? "", body);
  if (!event) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ event });
});

// Delete, for an event that was never published. Cancelling is an announcement
// to people who booked; a draft has nobody to announce to, and cancelling one
// would leave an event tagged both "Draft" and "Cancelled" that could never be
// removed. 409 rather than 403 on a published event: it isn't a permission
// problem, it's the wrong verb for that event's state.
export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const r = await deleteEvent(locals.actor, params.id ?? "");
  if (r.ok) return Response.json({ ok: true });
  if (r.reason === "not_found") return Response.json({ error: "not found" }, { status: 404 });
  if (r.reason === "has_bookings") return Response.json({ error: "This draft has bookings against it — cancel it instead." }, { status: 409 });
  if (r.reason === "has_buyers") return Response.json({ error: deleteBuyersLine(r.buyers) }, { status: 409 });
  if (r.reason === "has_proposals") return Response.json({ error: "People have proposed sessions for this event, so it can’t be deleted." }, { status: 409 });
  return Response.json({ error: "This event has been published. Cancel it instead, so anyone who booked is told." }, { status: 409 });
});
