import type { APIRoute } from "astro";

import { siteFileResponse } from "../../services/site-files.js";

// The brand files under /brand, behind the middleware's Signed-in only
// gate (lib/site-offline.ts `GATED_BRAND_FILES`). The current logo's files there
// stay static.
export const prerender = false;
export const GET: APIRoute = ({ params }) => siteFileResponse(`/brand/${params.file ?? ""}`);
