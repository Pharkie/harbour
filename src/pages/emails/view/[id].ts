import type { APIRoute } from "astro";

import { renderCampaignForView } from "../../../services/campaigns.js";

// Public "view in browser" for a sent campaign — the link in every campaign's
// footer. Renders the campaign in the branded frame; 404 for unknown/draft ids.
export const prerender = false;

/**
 * 🛑 THE EMAIL IS A DOCUMENT ON HARBOUR'S OWN ORIGIN, AND AN API RESPONSE GETS NO
 * SCRIPT RULE FROM ASTRO (middleware.ts adds only EXTRA_CSP). A campaign's
 * button and image links are addresses staff typed, so the response forbids
 * script itself: `sandbox` gives the page an opaque origin with no script, forms
 * or session, whatever a link says. Links still open, and pictures load from
 * wherever the campaign put them, as they do in a mail client. The middleware
 * appends frame-ancestors, base-uri, form-action and object-src.
 */
const CAMPAIGN_VIEW_CSP = "default-src 'none'; img-src * data:; style-src 'unsafe-inline'; sandbox allow-popups allow-popups-to-escape-sandbox";

export const GET: APIRoute = async ({ params }) => {
  const view = await renderCampaignForView(params.id ?? "");
  if (!view) return new Response("Not found", { status: 404 });
  return new Response(view.html, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": CAMPAIGN_VIEW_CSP } });
};
