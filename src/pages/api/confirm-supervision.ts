import type { APIRoute } from "astro";

import { confirmByToken } from "../../services/accreditation.js";

// The supervisor confirms via the tokenised link (no login). Form POST → confirm
// → redirect back to the thank-you state. Token-gated; single use.
export const prerender = false;

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData();
  const token = String(form.get("token") ?? "");
  const ok = await confirmByToken(token);
  return redirect(`/confirm-supervision/${encodeURIComponent(token)}?done=${ok ? "1" : "0"}`, 303);
};
