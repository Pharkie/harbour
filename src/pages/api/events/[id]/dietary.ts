import type { APIRoute } from "astro";

import { saveSpeakerDietary } from "../../../../services/event-dietary.js";

// A speaker's or host's dietary notes, from the form their signed link
// opens (services/event-dietary.ts). No sign-in: the signature is the access.
// A plain form POST, answered with a 303 back to the form.
export const prerender = false;

export const POST: APIRoute = async ({ params, request, redirect }) => {
  const form = await request.formData().catch(() => null);
  const slug = String(form?.get("slug") ?? "");
  const m = String(form?.get("m") ?? "");
  const t = String(form?.get("t") ?? "");
  const ok = await saveSpeakerDietary(params.id ?? "", m, t, form?.get("dietaryRequirements"));
  const back = `/events/${encodeURIComponent(slug)}/dietary?m=${encodeURIComponent(m)}&t=${encodeURIComponent(t)}`;
  return redirect(ok ? `${back}&saved=1` : back, 303);
};
