import type { APIRoute } from "astro";

import { tiersScreenState } from "../../../services/membership-tiers.js";
import { jsonRoute } from "../../../services/authz.js";

// The whole tier table for People → Membership tiers: every column, the member
// count per tier and how many of those Stripe still bills on the tier's Price —
// plus whether Stripe is switched on at all, which is one fact about the screen
// rather than a repeated one about each row.
//
// Its own route rather than a shape on `../index`, which serves the tier
// VOCABULARY — slug, name, price, order, joinable — to five other screens. One
// endpoint answering with two shapes depending on who asked is how a picker
// starts carrying counts it never wanted.
//
// people:read, asserted in the service. The writes on the sibling routes are
// superadmin; see services/membership-tiers.ts.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json(await tiersScreenState(locals.actor)));
