import type { APIRoute } from "astro";

import { nextWalkableStep, wizardModeFrom, wizardStepHref } from "../../../lib/onboarding-steps.js";
import { WIZARD_CARD_LIMIT, WIZARD_RATE_WINDOW, wizardRateKey } from "../../../lib/wizard-rate-limits.js";
import { ownCardCaptureUrl, ownCardPrompt } from "../../../services/membership.js";
import { wizardShapeFor } from "../../../services/member-wizard.js";
import { consume } from "../../../services/rate-limit.js";
import { cardsOpenAtLaunch } from "../../../services/stripe-client.js";
import { baseUrl } from "../../../lib/env.js";

/**
 * The welcome flow's "Add a payment card" step.
 *
 * 🛑 `ownCardCaptureUrl` decides which card-capture flow is the member's: hosted
 * Checkout in `setup` mode for a member with no Stripe customer (every member
 * the WordPress import created), the Billing Portal for one who has.
 *
 * 🛑 The setup flow comes back HERE; the portal goes onwards. The setup session
 * ends with a card saved and a subscription started, which only this step can
 * state ("Your card ending 4242 is saved…").
 */
export const prerender = false;

export const POST: APIRoute = async ({ locals, redirect, request }) => {
  const mode = wizardModeFrom((await request.formData().catch(() => null))?.get("mode"));
  const here = wizardStepHref(mode, "card");
  if (!locals.actor?.id) return redirect(`/sign-in?next=${here}`, 303);
  // Before launch the step asks for no card (`cardsOpenAtLaunch`), and a
  // hand-made post is refused the same, before Stripe is asked anything.
  if (cardsOpenAtLaunch()) return redirect(here, 303);

  // 🛑 Every press mints a Stripe session, and the setup path creates a Stripe
  // CUSTOMER per attempt (services/stripe.ts), so the press is rate limited.
  // Over the limit it is `cards=limited`, not `cards=error`: the window is an
  // hour, and "try again in a few minutes" would not be true. consume() returns
  // TRUE for allowed.
  if (!(await consume(wizardRateKey("card", locals.actor.id), WIZARD_CARD_LIMIT, WIZARD_RATE_WINDOW))) {
    return redirect(`${here}?cards=limited`, 303);
  }

  // Asked again here rather than trusted from the form: a member who added a
  // card in another tab, or whose membership changed under them, must not be
  // sent to a portal for a card they already have.
  const prompt = await ownCardPrompt(locals.actor.id);
  // The member's own shape, not an assumed one: in the annual round a member on
  // a tier with no listing skips a whole group. `nextWalkableStep`, because this
  // member may have no card step at all (the `!prompt.needed` branch below).
  const shape = await wizardShapeFor(locals.actor, mode);
  const onwards = wizardStepHref(mode, nextWalkableStep("card", shape));

  // 🛑 The short-circuit is WELCOME only. `prompt.needed` is `awaitsCard`, false
  // for a member with a subscription or inside a granted free year, but the
  // annual round draws the payment step for every billable tier. So in `renew`
  // the press is the intent and goes to `ownCardCaptureUrl`: the Billing Portal
  // for a member with a Stripe customer, setup Checkout for one without, and the
  // no_price / overdue / error answers below when neither opens. A
  // member who already has a subscription is safe on the setup path:
  // `start_autorenewal` takes the card and stops rather than subscribing them
  // twice (services/stripe.ts).
  //
  // In `welcome`, `showsPayment` IS `ownCardPrompt().needed`, so a POST with
  // nothing needed is a stale form or a second tab: move them on.
  if (mode === "welcome" && !prompt.needed) return redirect(onwards, 303);

  const res = await ownCardCaptureUrl(locals.actor, {
    successUrl: `${baseUrl()}${here}?cards=saved&session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${baseUrl()}${here}`,
    portalReturnUrl: `${baseUrl()}${onwards}`,
  });
  if (res.ok) return redirect(res.url, 303);
  // Overdue: the step now draws "Renew now", so this is a stale form. Back to
  // the step, with no flash for a state they never saw.
  if (res.reason === "overdue") return redirect(here, 303);
  // `no-price` is a tier with no Stripe Price, which only a payments-off beta or
  // dev has: the step says nothing about it. Every other refusal is the card
  // page that would not open.
  return redirect(`${here}?cards=${res.reason === "no_price" ? "no-price" : "error"}`, 303);
};
