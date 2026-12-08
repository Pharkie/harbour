import type { APIRoute } from "astro";

import { startRegistrationFeePayment } from "../../../../services/accreditation.js";
import { trustedOrigin } from "../../../../lib/allowed-hosts.js";

// Member self-service: pay the UKCP fee via Stripe Checkout from the Pay button
// on /account/accreditation, for a renewal submitted before its fee was paid
// (one paid first is paid from the review step, api/account/accreditation.ts).
// Creates (or reuses) a pending contribution and 303s the member to Stripe;
// coming back paid goes through the claim route, as the review step's does.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, redirect, url }) => {
  const form = await request.formData().catch(() => null);
  const submissionId = String(form?.get("submissionId") ?? "");
  const year = String(form?.get("year") ?? "");
  const back = (q: string) => {
    const params = [year ? `year=${year}` : "", q].filter(Boolean);
    return redirect(`/account/accreditation${params.length ? `?${params.join("&")}` : ""}`, 303);
  };

  const yearQ = year ? `year=${year}&` : "";
  const result = await startRegistrationFeePayment(locals.actor, submissionId, {
    successUrl: `${trustedOrigin(url)}/api/account/accreditation/paid?${yearQ}session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${trustedOrigin(url)}/account/accreditation${year ? `?year=${year}` : ""}`,
  });

  if (result.ok) return redirect(result.url, 303);
  if (result.reason === "already_paid") return back("paid=1");
  return back("error=payment-unavailable");
};
