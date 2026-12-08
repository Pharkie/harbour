import type { APIRoute } from "astro";

import { donationFundPath, isDonationFund } from "../../lib/donations.js";
import { createDonationCheckout } from "../../services/donations.js";
import { clientIp, consume } from "../../services/rate-limit.js";
import { trustedOrigin } from "../../lib/allowed-hosts.js";

// Public donation → Stripe Checkout. Form-POST (preset-amount buttons and the
// custom-amount form both target this). Guests and members alike; the webhook
// settles the contribution. Any refusal bounces back with ?donate=unavailable.
//
// The FUND comes from the form and decides where the donor is returned to, so
// /donate and /bursary share one route.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals, clientAddress }) => {
  const origin = trustedOrigin(new URL(request.url));
  const form = await request.formData().catch(() => null);

  // Unknown or missing fund falls back to the general one rather than erroring:
  // the donor has done nothing wrong, and a gift is better banked than bounced.
  const raw_fund = String(form?.get("fund") ?? "general");
  const fund = isDonationFund(raw_fund) ? raw_fund : "general";
  const back = `${origin}${donationFundPath(fund)}`;

  // A signed-out gift opens a Stripe session and a pending contribution, so it
  // is limited per address. The refusal reads as a payment that could not start.
  if (!locals.actor?.id && !(await consume(`donate:${clientIp(request, clientAddress)}`, 10, 60 * 60))) {
    return Response.redirect(`${back}?donate=unavailable`, 303);
  }

  const raw = String(form?.get("amount") ?? "").replace(/[^0-9.]/g, "");
  const amountPennies = Math.round(parseFloat(raw) * 100);

  // The declarant's name and home address, typed beside the Gift Aid tick by a
  // donor whose address the Society does not hold (lib/gift-aid.ts GiftAidAsk).
  const field = (k: string): string => String(form?.get(k) ?? "").slice(0, 200);
  const result = await createDonationCheckout(
    locals.actor,
    {
      amountPennies,
      fund,
      giftAid: String(form?.get("giftAid") ?? "") === "on",
      declarant: { name: field("giftAidName"), address: field("giftAidAddress"), postcode: field("giftAidPostcode") },
    },
    { successUrl: `${back}?donated=1`, cancelUrl: back },
  );
  if (!result.ok && result.reason === "invalid_amount") return Response.redirect(`${back}?donate=invalid`, 303);
  if (!result.ok && result.reason === "gift_aid_incomplete") return Response.redirect(`${back}?donate=gift_aid`, 303);
  // The sentence the join and the booking use; on `payment_unavailable` the
  // service has already released the pending contribution.
  if (!result.ok) return Response.redirect(`${back}?donate=unavailable`, 303);
  return Response.redirect(result.checkoutUrl, 303);
};
