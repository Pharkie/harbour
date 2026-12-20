import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../services/authz.js";
import { listNotifications, updateNotification } from "../../services/notifications.js";

export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json(await listNotifications(locals.actor)));

export const POST: APIRoute = jsonRoute(async ({ locals, request }) => {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ServiceError("invalid", "Invalid JSON.");
  }
  return Response.json(await updateNotification(locals.actor, body));
});
