import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../services/authz.js";
import { deleteVenue, updateVenue } from "../../../services/venues.js";

export const prerender = false;

export const PATCH: APIRoute = async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { name?: unknown; address?: unknown; city?: unknown; postcode?: unknown; mapsUrl?: unknown };
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  try {
    const venue = await updateVenue(locals.actor, params.id ?? "", {
      name: str(body.name),
      address: str(body.address),
      city: str(body.city),
      postcode: str(body.postcode),
      mapsUrl: str(body.mapsUrl),
    });
    return Response.json({ venue });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};

export const DELETE: APIRoute = async ({ params, locals }) => {
  try {
    await deleteVenue(locals.actor, params.id ?? "");
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
