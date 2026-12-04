import type { APIRoute } from "astro";

import { twoFactorStatus } from "../../../services/two-factor.js";

// Self-service two-factor (TOTP). Status for the account setup island.
export const prerender = false;

export const GET: APIRoute = async ({ locals }) => Response.json(await twoFactorStatus(locals.actor));
