import type { APIRoute } from "astro";

import { recordConversion } from "../../../../services/campaigns.js";
import { bookEvent, releaseUnpaidBooking } from "../../../../services/events.js";
import { declarantDetailsReady, declareGiftAid, giftAidEnabled } from "../../../../services/gift-aid.js";
import { bookRecording, releaseUnpaidRecording } from "../../../../services/event-recording-sales.js";
import { clientIp, consume } from "../../../../services/rate-limit.js";
import { createCombinedCheckout, createContributionCheckout, isStripeConfigured } from "../../../../services/stripe.js";
import { trustedOrigin } from "../../../../lib/allowed-hosts.js";

// Public event booking. Records a place (free → settled, paid → pending until
// Stripe Checkout settles it via webhook). Members book against their account;
// signed-out attendees provide a name + email. When Stripe is configured and the
// ticket is paid, the response carries a `checkoutUrl` for the client to redirect
// to; otherwise the booking stands as a reserved place ("payment link coming").
//
// TWO REQUEST SHAPES, one code path. The island posts JSON and reads the JSON
// back. A browser with JavaScript off posts the SAME form as a normal form POST
// (application/x-www-form-urlencoded) and gets a 303 back to the event page
// with a flag, which the page renders, so booking works without JavaScript.
//
// The same shape /api/donate and /api/contact have, for the reason
// DonateForm.astro gives: a flow that quietly stops working without a bundle is
// worse than a plainer one that always works.
export const prerender = false;

const REASON_STATUS: Record<string, number> = {
  not_found: 404,
  past: 409,
  members_only: 403,
  student_members_only: 403,
  needs_declaration: 422,
  bad_ticket: 400,
  already_booked: 409,
  need_contact: 422,
  bad_email: 422,
  bad_name: 422,
  bad_quantity: 400,
  full: 409,
  type_full: 409,
  sale_ended: 409,
  booking_closed: 409,
  payments_not_live: 503,
  // 🛑 NOT 400, AND NOT `payments_not_live`. Nothing about the request was wrong
  // and the keys ARE live — Stripe is having a bad minute — so the honest code is
  // the one that says "come back", the same 503 its dormant-keys neighbour uses
  // for the other reason a payment cannot start.
  payment_unavailable: 503,
  bad_donation: 400,
  donations_off: 400,
  gift_aid_incomplete: 422,
  rate_limited: 429,
};

export const POST: APIRoute = async ({ params, request, locals, redirect, clientAddress }) => {
  // A form POST is a no-JS browser; JSON is the island. `slug` rides the form so
  // the redirect can land on the event page, which this route only knows by id
  // (the same hidden field the enquiry form uses).
  const isForm = (request.headers.get("content-type") ?? "").includes("form");
  let form: FormData | null = null;
  if (isForm) form = await request.formData().catch(() => null);
  const slug = String(form?.get("slug") ?? "");
  const backTo = (flag: string) => `/events/${encodeURIComponent(slug)}?${flag}#event-booking-panel`;

  // A signed-out booking holds places and makes a contact, so it is limited per
  // address, as the waiting list is. A signed-in booker is not counted.
  if (!locals.actor?.id && !(await consume(`book:${clientIp(request, clientAddress)}`, 10, 60 * 60))) {
    if (isForm) return redirect(backTo("book=rate_limited"), 303);
    return Response.json({ ok: false, reason: "rate_limited" }, { status: REASON_STATUS.rate_limited });
  }

  // Buying the event's recording (services/event-recording-sales.ts) is a
  // plain form, no island, and goes round the place-booking below: it holds no
  // place, takes no gift and has no ticket types.
  if (isForm && form?.get("recording") != null) {
    const origin = trustedOrigin(new URL(request.url));
    const eventId = params.id ?? "";
    const bought = await bookRecording(locals.actor, eventId);
    // The page's own word for the members' rule, kept apart from the gate's (lib/member-gate.ts).
    if (!bought.ok) return redirect(backTo(`recording=${bought.reason === "members_only" ? "for_members" : encodeURIComponent(bought.reason)}`), 303);
    if (bought.free) {
      await confirmBooking(bought.contributionId);
      return redirect(backTo("recording=bought"), 303);
    }
    const back = `${origin}/api/events/${encodeURIComponent(eventId)}/checkout-return`;
    const checkout = await createContributionCheckout(bought.contributionId, {
      successUrl: `${back}?paid=1&recording=1`,
      cancelUrl: `${back}?cancelled=${bought.contributionId}&recording=1`,
      customerEmail: locals.member?.email ?? null,
      productName: `Recording of ${bought.title}`,
    });
    if (checkout.ok) return redirect(checkout.url, 303);
    await releaseUnpaidRecording(bought.contributionId);
    return redirect(backTo("recording=payment_unavailable"), 303);
  }

  const body = isForm
    ? {
        ticketLabel: String(form?.get("ticketLabel") ?? ""),
        attendeeName: String(form?.get("attendeeName") ?? "") || undefined,
        attendeeEmail: String(form?.get("attendeeEmail") ?? "") || undefined,
        cref: String(form?.get("cref") ?? "") || undefined,
        quantity: form?.get("quantity") == null ? undefined : Number(form?.get("quantity")),
        // Deliberately no donation on the no-JS path: the amount ladder is a React
        // control, and a gift needs Stripe live anyway. A booking still works.
        donationPennies: undefined,
        giftAid: undefined,
        giftAidAddress: undefined,
        giftAidPostcode: undefined,
        // The needs disclosure DOES work without JavaScript: it is the one field
        // on this panel that has to reach a caretaker. Non-empty text is the
        // disclosure; the one-step field has no tick.
        accessNeeds: String(form?.get("accessNeeds") ?? "").trim() || undefined,
        dietaryRequirements: String(form?.get("dietaryRequirements") ?? "").trim() || undefined,
        // The declared rate's tick, a checkbox: present means ticked.
        eligibilityDeclared: form?.get("eligibilityDeclared") != null,
      }
    : ((await request.json().catch(() => ({}))) as {
    ticketLabel?: string;
    attendeeName?: string;
    attendeeEmail?: string;
    cref?: string;
    /** Optional gift added to this booking, in pennies. */
    donationPennies?: number;
    /** The donor ticked the Gift Aid declaration for that gift. */
    giftAid?: boolean;
    /** The declarant's home address, from a donor whose address the Society
     *  does not hold. A guest declares under `attendeeName`. */
    giftAidAddress?: string;
    giftAidPostcode?: string;
    /** One place per booking: more than one is refused rather than booked as
     *  one. */
    quantity?: number;
    /** The booker's own access or communication needs for this event (§85). */
    accessNeeds?: string;
    /** Dietary notes, kept only when the event asks (lib/dietary.ts). */
    dietaryRequirements?: string;
    /** The booker ticked that they are eligible for a declared rate. */
    eligibilityDeclared?: boolean;
  });
  if (body.quantity !== undefined && body.quantity !== 1) {
    if (isForm) return redirect(backTo("book=bad_quantity"), 303);
    return Response.json({ ok: false, reason: "bad_quantity" }, { status: REASON_STATUS.bad_quantity });
  }

  // A Gift Aid tick without the name and home address to claim with is refused
  // BEFORE the booking, so nothing is held: it can never become a gift with its
  // declaration dropped. The panel asks for what this asks (`giftAidAskFor`).
  const declarant = {
    name: typeof body.attendeeName === "string" ? body.attendeeName.slice(0, 200) : "",
    address: typeof body.giftAidAddress === "string" ? body.giftAidAddress.slice(0, 200) : "",
    postcode: typeof body.giftAidPostcode === "string" ? body.giftAidPostcode.slice(0, 20) : "",
  };
  const declaring = body.giftAid === true && typeof body.donationPennies === "number" && body.donationPennies > 0 && (await giftAidEnabled());
  if (declaring && !(await declarantDetailsReady(locals.actor, declarant))) {
    return Response.json({ ok: false, reason: "gift_aid_incomplete" }, { status: REASON_STATUS.gift_aid_incomplete });
  }
  const result = await bookEvent(locals.actor, params.id ?? "", {
    ticketLabel: body.ticketLabel ?? "",
    attendeeName: body.attendeeName,
    attendeeEmail: body.attendeeEmail,
    donationPennies: typeof body.donationPennies === "number" ? body.donationPennies : undefined,
    accessNeeds: typeof body.accessNeeds === "string" ? body.accessNeeds : undefined,
    dietaryRequirements: typeof body.dietaryRequirements === "string" ? body.dietaryRequirements : undefined,
    eligibilityDeclared: body.eligibilityDeclared === true,
  });
  if (!result.ok) {
    if (isForm) return redirect(backTo(`book=${encodeURIComponent(result.reason)}`), 303);
    return Response.json(result, { status: REASON_STATUS[result.reason] ?? 400 });
  }

  // The declaration attaches to the DONATION contribution, never the ticket:
  // Gift Aid cannot be claimed on a place at an event. bookEvent writes the two
  // as separate lines, and recordDeclaration refuses anything that isn't a
  // donation, so the rule holds even if this route is called wrongly.
  //
  // Best effort AFTER the booking: a Gift Aid problem must never cost someone
  // their seat. An unrecorded declaration means we don't claim; a lost booking
  // means someone turns up to an event they aren't on the list for.
  //
  // A guest's declaration names the person the booking found or made for them.
  if (declaring && result.donationContributionId) {
    const declaration = await declareGiftAid(result.donationContributionId, locals.actor, declarant).catch(() => null);
    if (!declaration?.ok) {
      console.warn("[gift-aid] declaration not recorded for donation", result.donationContributionId, declaration && "reason" in declaration ? declaration.reason : "threw");
    }
  }

  // Campaign attribution: the booker arrived via a tracked link (?cref=<campaign>)
  // from an email. If they're a member who received it, credit the conversion.
  //
  // Left standing even when the booking below is released for want of a payment,
  // and that is a choice rather than an oversight: the campaign's question is
  // whether the email moved somebody to act, and it did. The count is idempotent
  // per recipient (services/campaigns.ts), so the retry that succeeds does not
  // add a second.
  if (body.cref && locals.actor?.id) await recordConversion(body.cref, locals.actor.id);

  // Anything to pay + live Stripe → hand off to Checkout. The pending
  // contributions are already recorded; the webhook settles them on payment.
  // Free and unconfigured paths keep the reserved place.
  //
  // A free ticket with a donation has no ticket contribution worth charging, so
  // the gift becomes the primary line — otherwise a £0 line item would be sent to
  // Stripe, which rejects it.
  if (!result.free && isStripeConfigured()) {
    const origin = trustedOrigin(new URL(request.url));
    const ids = [
      // What is owed, not the tier price: a comped place is a £0 contribution and
      // must not become a Checkout line item.
      ...(result.chargeablePennies > 0 && result.contributionId ? [result.contributionId] : []),
      ...(result.donationContributionId ? [result.donationContributionId] : []),
    ];
    // Both come back to the event's booking panel (api/events/[id]/checkout-return.ts).
    // Coming back unpaid names the held place, so it is released at once: a
    // place held for a Session nobody is on is not theirs, and the panel would
    // read it as a ticket bought. A comped place with a gift holds nothing.
    const back = `${origin}/api/events/${encodeURIComponent(params.id ?? "")}/checkout-return`;
    const urls = {
      successUrl: `${back}?paid=1`,
      cancelUrl: result.chargeablePennies > 0 && result.contributionId ? `${back}?cancelled=${result.contributionId}` : back,
      customerEmail: body.attendeeEmail ?? null,
    };
    const checkout = ids.length > 1 ? await createCombinedCheckout(ids, urls) : ids[0] ? await createContributionCheckout(ids[0], urls) : null;
    // A no-JS browser goes straight to Checkout; the island is handed the URL and
    // navigates itself.
    if (checkout?.ok) {
      // A £0 place with a gift attached is real from here on, whether or not
      // the gift is then paid: Stripe has agreed to take the gift, so the seat
      // is no longer one `releaseUnpaidBooking` can take back. Confirm it now;
      // the gift gets its own receipt when it settles. A CHARGED place waits for
      // the settlement, which is what confirms it (services/stripe.ts).
      if (result.chargeablePennies === 0 && result.contributionId) await confirmBooking(result.contributionId);
      return isForm ? redirect(checkout.url, 303) : Response.json({ ...result, checkoutUrl: checkout.url });
    }

    // 🛑 STRIPE SAID NO, SO THE BOOKING IS TAKEN BACK: if no-one can pay, no-one
    // can book. Falling through would tell the panel the place was booked, with
    // a seat gone and nobody paying.
    //
    // EVERY refusal, not only Stripe's own: `not_found` and `already_paid` off
    // this call are races, and each means the same thing to the person standing
    // there. `checkout` is null only when there was nothing chargeable to send,
    // which this branch cannot reach: `result.free` is false, so at least one of
    // the two ids exists.
    if (checkout) {
      await releaseUnpaidBooking(locals.actor, params.id ?? "", result, checkout.reason);
      if (isForm) return redirect(backTo("book=payment_unavailable"), 303);
      return Response.json({ ok: false, reason: "payment_unavailable" }, { status: REASON_STATUS.payment_unavailable });
    }
  }
  // A free place is real the moment it is booked — there is no payment to settle
  // and so no webhook to confirm it from — so the confirmation goes from here.
  if (result.free && result.contributionId) await confirmBooking(result.contributionId);
  if (isForm) return redirect(backTo("booked=1"), 303);
  return Response.json(result);
};

/** The booking confirmation, best-effort: a mail fault must never cost anyone
 *  the seat they have just been given. Once per booking however often it is
 *  asked (services/payment-emails.ts). */
async function confirmBooking(ticketContributionId: string): Promise<void> {
  try {
    const { sendBookingConfirmation } = await import("../../../../services/payment-emails.js");
    await sendBookingConfirmation(ticketContributionId);
  } catch {
    // The seat stands; the account page shows it either way.
  }
}
