import type { APIRoute } from "astro";

import { setOwnMarketing } from "../../../services/email-prefs.js";
import { EMAIL_CATEGORY_KEYS, touchedFromForm, type EmailCategory } from "../../../lib/email-prefs.js";

// Member self-service: save marketing email preferences. Plain form POST (works
// without JS) — an unticked checkbox is simply absent, so we read each category
// as ticked-or-not. `marketing` is the master switch. 303 back with a flash.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  if (!locals.actor?.id) return redirect("/sign-in?next=/account/details", 303);
  const form = await request.formData();
  const optIn = form.get("marketing") != null;
  const categories = Object.fromEntries(EMAIL_CATEGORY_KEYS.map((k) => [k, form.get(`cat:${k}`) != null])) as Record<EmailCategory, boolean>;
  await setOwnMarketing(locals.actor, optIn, categories, touchedFromForm((n) => form.get(n)));
  return redirect("/account/details?prefs=1#email-prefs", 303);
};
