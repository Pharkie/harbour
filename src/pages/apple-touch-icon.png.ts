import type { APIRoute } from "astro";

import { siteFileResponse } from "../services/site-files.js";

// The brand icon, behind the middleware's Signed-in only gate
// (lib/site-offline.ts `GATED_BRAND_FILES`).
export const prerender = false;
export const GET: APIRoute = () => siteFileResponse("/apple-touch-icon.png");
