import type { APIRoute } from "astro";

import { confirmMailingListSignup, mailingListConfirmPath } from "../../../services/mailing-list.js";

// The button on a mailing-list confirmation link's page. A POST, never the GET
// of the link itself: a mail gateway that prefetches links (Outlook's Safe
// Links does) would otherwise sign up every address it scanned.
export const prerender = false;

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData().catch(() => null);
  const token = String(form?.get("token") ?? "");
  const result = await confirmMailingListSignup(token);
  return redirect(`${mailingListConfirmPath(encodeURIComponent(token))}?done=${result.ok ? "1" : "0"}`, 303);
};
