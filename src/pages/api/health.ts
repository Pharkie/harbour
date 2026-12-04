import type { APIRoute } from "astro";

import { pingDb } from "../../services/health.js";

// Readiness check for Better Stack / deploy probes: liveness + a DB ping.
// 200 when the DB is reachable, 503 otherwise. The DB query lives in the health
// service (services/health.ts) so this route imports no db client (layering).
export const prerender = false;

export const GET: APIRoute = async () => {
  const dbOk = await pingDb();
  return Response.json(
    { status: dbOk ? "ok" : "degraded", db: dbOk ? "up" : "down", time: new Date().toISOString() },
    { status: dbOk ? 200 : 503 },
  );
};
