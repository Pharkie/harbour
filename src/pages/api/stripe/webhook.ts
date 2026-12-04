import type { APIRoute } from "astro";

import { applySettlement, isStripeConfigured, planSettlement, verifyWebhookEvent } from "../../../services/stripe.js";

// Stripe webhook sink. Settles the `contributions` / `memberships` rows the rest
// of the app records as `pending`. Signature-verified against
// STRIPE_WEBHOOK_SECRET; the raw request body is required for that, so this
// route reads request.text() (never request.json()).
//
// Astro's default checkOrigin CSRF guard does not apply here: it only checks
// form-encoded content types, and Stripe posts application/json with no Origin.
export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  if (!isStripeConfigured()) return new Response("Stripe not configured", { status: 503 });
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response("Missing stripe-signature", { status: 400 });

  const payload = await request.text();

  // Two failure classes, two statuses (Stripe retries on any non-2xx, so the
  // split decides whether a retry can ever help):
  //   400 — bad signature / malformed event: terminal; the retry would re-send
  //         the same bytes and fail the same way.
  //   500 — settlement (DB) failure: transient; Stripe's retry schedule is
  //         exactly the recovery we want.
  let event;
  let plan;
  try {
    event = await verifyWebhookEvent(payload, signature);
    plan = planSettlement(event);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid webhook";
    return new Response(`Webhook error: ${message}`, { status: 400 });
  }
  try {
    const result = await applySettlement(plan);
    return Response.json({ type: event.type, settlement: result.applied, changed: result.changed });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Settlement failed";
    return new Response(`Webhook processing error (safe to retry): ${message}`, { status: 500 });
  }
};
