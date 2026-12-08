import type { APIRoute } from "astro";

import { safeNextPath } from "../../../../lib/safe-redirect.js";
import { ServiceError } from "../../../../services/authz.js";
import { purchaseArticle } from "../../../../services/journal.js";
import { clientIp, consume } from "../../../../services/rate-limit.js";
import { trustedOrigin } from "../../../../lib/allowed-hosts.js";

// Buy a single paywalled article — guest-friendly: no account up front. Plain
// form POST from the article gate → straight to Stripe Checkout (Stripe
// collects the email); the account materialises from the payment (webhook /
// claim endpoint). A checkout that cannot start → back with ?purchase=failed.
export const prerender = false;

export const POST: APIRoute = async ({ params, request, locals, clientAddress }) => {
  const form = await request.formData().catch(() => null);
  const back = safeNextPath(form?.get("back")) ?? "/journal";
  const origin = trustedOrigin(new URL(request.url));
  // Unauthenticated + creates a pending contribution and a Stripe session per
  // call — cap per IP so it can't be used as a checkout-spam cannon.
  if (!(await consume(`purchase:${clientIp(request, clientAddress)}`, 20, 60 * 60))) {
    return Response.redirect(`${origin}${back}`, 303);
  }
  try {
    const result = await purchaseArticle(locals.actor, params.id ?? "", {
      // Success runs through the claim endpoint: verify the paid session, settle,
      // and sign the (guest) buyer's browser in so they read immediately.
      successUrl: `${origin}/api/journal/purchase/claim?back=${encodeURIComponent(back)}&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${origin}${back}`,
    });
    if (!result.ok && result.reason === "not_found") return Response.redirect(`${origin}${back}`, 303);
    // Theirs already (a second tab, or an earlier press paid meanwhile): back to
    // read it, as the claim route sends a buyer.
    if (!result.ok && result.reason === "already_paid") return Response.redirect(`${origin}${back}?purchased=1`, 303);
    if (!result.ok) return Response.redirect(`${origin}${back}?purchase=failed`, 303);
    return Response.redirect(result.checkoutUrl ?? `${origin}${back}?purchase=failed`, 303);
  } catch (err) {
    // getJournalPrices throws ServiceError("invalid") when prices aren't set —
    // a purchase that could not start, not a 500.
    if (err instanceof ServiceError) return Response.redirect(`${origin}${back}?purchase=failed`, 303);
    throw err;
  }
};
