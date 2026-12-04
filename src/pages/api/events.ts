import type { APIRoute } from "astro";

import { jsonRoute } from "../../services/authz.js";
import { createEvent, listEventsForAdmin, type EventCreate } from "../../services/events.js";

// Thin REST adapter over the events service for the admin SPA. No DB access
// here; SSR public pages call the service in-process instead.
export const prerender = false;

// 🛑 THE WHOLE EVENT, IN ONE POST. "Add an event" is a single page with one
// Create at the foot, so this takes everything that page collected rather than
// a title followed by a PATCH — a create that takes two requests can
// half-succeed, and the office would be left with a row called "New event" and
// no idea which of their fields had landed.
//
// The body is not narrowed field by field here: `createEvent` hands everything
// but the title and the start to `updateEvent`, which is where every field in
// this shape is already validated for the record. `published` is typed off
// `EventCreate` — an event is born a draft and publishing is the record's own
// act.
export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as EventCreate;
  const { id } = await createEvent(locals.actor, body ?? {});
  return Response.json({ id });
});

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  return Response.json({ events: await listEventsForAdmin(locals.actor) });
});
