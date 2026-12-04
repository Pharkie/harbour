import type { APIRoute } from "astro";

import { assertSection, jsonRoute } from "../../../services/authz.js";
import { uploadCampaignImage } from "../../../services/campaigns.js";

// Upload an image for a newsletter image block. Multipart (field "image").
// Returns an absolute public URL. Admin-only.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ locals, request }) => {
  // Before the body. Read level, matching `uploadCampaignImage`'s own assert —
  // the newsletter editor is a read-level tool in the emails section.
  assertSection(locals.actor, "emails", "write");
  const form = await request.formData();
  const file = form.get("image");
  if (!(file instanceof File)) return Response.json({ error: "No image provided" }, { status: 400 });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const res = await uploadCampaignImage(locals.actor, bytes, file.type);
  if ("error" in res) return Response.json({ error: res.error }, { status: 400 });
  return Response.json(res);
});
