import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { applyPendingTierMoveNow, cancelPendingTierMove } from "../../../../services/pending-tier-move.js";

// A tier change waiting for the renewal date: POST makes it now, DELETE cancels it.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => Response.json(await applyPendingTierMoveNow(locals.actor, params.id ?? "")));

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => Response.json({ ok: true, ...(await cancelPendingTierMove(locals.actor, params.id ?? "")) }));
