import type { APIRoute } from "astro";

import { safeNextPath } from "../../../lib/safe-redirect.js";
import { updateOwnProfile } from "../../../services/account.js";

// The public-listing switch, and NOTHING else.
//
// 🛑 A TOGGLE MUST NOT POST TO A FORM ENDPOINT IT DOES NOT FILL IN.
// /api/account/profile reads bio, accreditation, languages, websites and the
// rest out of the request, so a switch posting there without them would blank
// the lot. A route that changes one thing cannot do that: everything else
// about the member is absent from this handler by construction, not by
// remembering to send hidden inputs.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  if (!locals.actor?.id) return redirect("/sign-in?next=/account", 303);
  const form = await request.formData();

  // Own-origin PATHS only, via the ONE checker: safe-redirect.ts records the
  // bypass hand-rolled copies miss (/\\evil.com folds to https://evil.com).
  const back = safeNextPath(form.get("returnTo")) ?? "/account";

  // An unticked checkbox posts NOTHING, so absence is the "off" signal here.
  // That is safe on a route whose only job is this switch.
  const result = await updateOwnProfile(locals.actor, { directoryOptIn: form.get("directoryOptIn") === "on" });
  if (!result.ok) return redirect(`${back}?error=${result.reason}`, 303);
  // Refused because there is nowhere to place them — the page names the fix.
  if (result.optInBlockedReason) return redirect(`${back}?optin=blocked`, 303);
  return redirect(`${back}?listing=saved`, 303);
};
