import type { APIRoute } from "astro";

import { setOwnAutoRenewal } from "../../../services/membership.js";

// Member self-service over their OWN membership renewal. Form POST (no JS needed):
// turn auto-renewal off (cancel at period end) or back on → 303 back with a flash.
// Gated on a signed-in actor; the service only ever touches the actor's membership.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  if (!locals.actor?.id) return redirect("/sign-in?next=/account", 303);
  const form = await request.formData();
  const action = String(form.get("action") ?? "");
  const autoRenew = action === "resume-renewal";
  if (action !== "pause-renewal" && action !== "resume-renewal") return redirect("/account?membership=error", 303);

  const res = await setOwnAutoRenewal(locals.actor, autoRenew);
  // "Nothing to turn on" is not an error, and must not be reported as one: the
  // membership has no subscription behind it, so the honest answer names the
  // thing that would give it one. See setOwnAutoRenewal.
  if (!res.ok && res.reason === "no_subscription") return redirect("/account?membership=unavailable", 303);
  // Stripe refused, so nothing changed: the flash says which way it still is.
  if (!res.ok && res.reason === "stripe_refused") return redirect(`/account?membership=${autoRenew ? "still-off" : "still-on"}`, 303);
  if (!res.ok) return redirect("/account?membership=error", 303);
  return redirect(`/account?membership=${autoRenew ? "resumed" : "paused"}`, 303);
};
