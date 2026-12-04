import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { listAttendees, setTicketAttendance } from "../../../../services/event-attendees.js";

// One event's ATTENDEES — the bookings, with the counts the chips read and each
// person's access needs already resolved (design §84). Ticket-level: an older
// booking of several places is several seats, each with its own name and
// possibly its own needs, so this list must not dedupe by member the way the
// CPD one does.
//
// POST ticks ONE seat's attendance, because a party may be a person short on
// the day.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const list = await listAttendees(locals.actor, params.id ?? "");
  if (!list) return Response.json({ error: "Event not found." }, { status: 404 });
  return Response.json(list);
});

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { ticketId?: string; attended?: boolean };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const ok = await setTicketAttendance(locals.actor, body.ticketId ?? "", body.attended === true);
  if (!ok) return Response.json({ error: "That booking can’t be marked." }, { status: 404 });
  return Response.json({ ok: true });
});
