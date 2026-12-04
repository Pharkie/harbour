import type { APIRoute } from "astro";

import { ownCardCaptureUrl } from "../../../services/membership.js";
import { cardsOpenAtLaunch } from "../../../services/stripe-client.js";
import { baseUrl } from "../../../lib/env.js";

// The account card's two payment controls — the "Visit Stripe for payments and invoices" link for a member
// with a subscription, and "Add a payment card" for a migrated one who has none. Both
// are the same errand, so both post here and `ownCardCaptureUrl` decides which
// flow is theirs: the hosted Billing Portal when Stripe already knows them, and
// a `mode: "setup"` Checkout Session when it does not.
//
// A refusal bounces back with a flash rather than erroring.
export const prerender = false;

export const POST: APIRoute = async ({ locals, redirect }) => {
  if (!locals.actor?.id) return redirect("/sign-in?next=/account", 303);
  // Before launch the account card draws no card button; a hand-made post is
  // refused the same, before Stripe is asked anything (`cardsOpenAtLaunch`).
  if (cardsOpenAtLaunch()) return redirect("/account", 303);
  const res = await ownCardCaptureUrl(locals.actor, {
    successUrl: `${baseUrl()}/account?billing=saved&session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${baseUrl()}/account`,
    portalReturnUrl: `${baseUrl()}/account`,
  });
  if (res.ok) return redirect(res.url, 303);
  // Their year has run out, so the card offers "Renew now" instead and this POST
  // is a stale form. Back to the page that draws the right button — no flash,
  // because nothing went wrong that they saw happen.
  if (res.reason === "overdue") return redirect("/account", 303);
  return redirect(`/account?billing=${res.reason === "no_price" ? "no-price" : "error"}`, 303);
};
