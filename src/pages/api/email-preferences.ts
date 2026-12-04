import type { APIRoute } from "astro";

import { setMarketingByMember } from "../../services/email-prefs.js";
import { verifyEmailPreferences } from "../../services/unsubscribe.js";
import { EMAIL_CATEGORY_KEYS, touchedFromForm, type EmailCategory } from "../../lib/email-prefs.js";

// Save marketing preferences from the no-sign-in token page (the "Manage email
// preferences" link in email footers). The HMAC token authenticates the member;
// a plain form POST (works without JS) — an unticked checkbox is absent.
export const prerender = false;

export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData();
  const m = String(form.get("m") ?? "");
  const t = String(form.get("t") ?? "");
  if (!m || !t || !verifyEmailPreferences(m, t)) return redirect(`/email-preferences?m=${encodeURIComponent(m)}&t=${encodeURIComponent(t)}&error=1`, 303);

  const optIn = form.get("marketing") != null;
  const categories = Object.fromEntries(EMAIL_CATEGORY_KEYS.map((k) => [k, form.get(`cat:${k}`) != null])) as Record<EmailCategory, boolean>;
  await setMarketingByMember(m, optIn, categories, touchedFromForm((n) => form.get(n)));
  return redirect(`/email-preferences?m=${encodeURIComponent(m)}&t=${encodeURIComponent(t)}&saved=1`, 303);
};
