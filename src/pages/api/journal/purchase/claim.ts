import type { APIRoute } from "astro";

import { safeNextPath } from "../../../../lib/safe-redirect.js";
import { addPurchaseGrant, purchaseGrantsFrom } from "../../../../services/purchase-grant.js";
import { claimCheckoutSession } from "../../../../services/stripe.js";

// Stripe Checkout success redirect for journal purchases. Verifies the session
// server-side (paid ✓), settles the contribution (idempotent with the webhook),
// and on the FIRST claim gives this browser a grant to read what it just bought
// (services/purchase-grant.ts). It signs nobody in, whoever the address on
// Stripe's page belongs to (see `claimCheckoutSession`): the account is reached by
// its password, or by a link sent to its address. Replays and shared URLs settle nothing and
// grant nothing.
export const prerender = false;

export const GET: APIRoute = async ({ url, cookies, locals, redirect }) => {
  const back = safeNextPath(url.searchParams.get("back")) ?? "/journal";
  const sessionId = url.searchParams.get("session_id") ?? "";
  const claim = await claimCheckoutSession(sessionId);
  if (!claim.ok) return redirect(back, 303);

  // Signed in to the account the purchase is on, the account reads it. Anyone
  // else (signed out, or signed in to a different account than the address
  // paid with) reads it by this browser's grant.
  const ownAccount = locals.member != null && claim.memberId === locals.member.id;
  const granted = claim.grantable != null && !ownAccount && addPurchaseGrant(cookies, claim.grantable, url.protocol === "https:");
  if (!locals.member && claim.memberId && !granted && !heldHere(cookies, claim.contributionId)) {
    // Nothing for this browser to read by (a replay in another browser, say):
    // the purchase is on the account, and they sign in the ordinary way to
    // read it. Sent back to the page they bought from, or it would still show
    // the paywall and offer to sell them the article again.
    return redirect(`/sign-in?next=${encodeURIComponent(`${back}?purchased=1`)}`, 303);
  }
  return redirect(`${back}?purchased=1`, 303);
};

/** A reload of the success page in the browser that paid: it holds the grant already. */
const heldHere = (cookies: Parameters<typeof purchaseGrantsFrom>[0], contributionId: string): boolean =>
  purchaseGrantsFrom(cookies).includes(contributionId);
