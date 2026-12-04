import type { APIRoute } from "astro";

import { claimCheckoutSession } from "../../../../services/stripe.js";

// Where Stripe Checkout sends a member back once the UKCP fee is paid. It
// settles the payment from Stripe's own record of the Session, which marks the
// fee paid and submits the renewal (services/stripe.ts, applySettlement), so
// the page they land on already shows it submitted; the webhook does the same
// and whichever runs second finds nothing to do. A Session that is not paid
// settles nothing, and the page says the payment is still being confirmed.
//
// Signed in like every member route: a browser whose session ended meanwhile
// is sent to sign in, and the webhook submits the renewal regardless.
export const prerender = false;

export const GET: APIRoute = async ({ url, redirect }) => {
  // Read off the address, so only a year goes back into the next one.
  const year = url.searchParams.get("year");
  const yearQ = year && /^\d{4}$/.test(year) ? `year=${year}&` : "";
  // A fault here is the webhook's to finish (Stripe retries it), never a
  // broken page for somebody who has just paid.
  await claimCheckoutSession(url.searchParams.get("session_id") ?? "").catch((err) => {
    console.error("[accreditation] could not settle the UKCP fee on return —", err instanceof Error ? err.message : err);
  });
  return redirect(`/account/accreditation?${yearQ}paid=1`, 303);
};
