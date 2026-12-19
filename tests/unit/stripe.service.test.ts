import type Stripe from "stripe";
import { describe, expect, it } from "vitest";

import { isStripeConfigured, planSettlement } from "../../src/services/stripe.js";

// planSettlement is pure: a Stripe event → the single DB change it implies. These
// tests pin every branch with hand-built events (no DB, no network), the way the
// other service tests pin authz.
const event = (type: string, object: unknown): Stripe.Event => ({ type, data: { object } }) as unknown as Stripe.Event;

describe("stripe — configuration", () => {
  it("reports not-configured when no key is in the env (the default for CI/dev)", () => {
    expect(isStripeConfigured()).toBe(false);
  });
});

describe("planSettlement — one-off contributions (checkout.session.completed, payment mode)", () => {
  it("settles the contribution named in metadata, capturing the payment intent", () => {
    const s = planSettlement(event("checkout.session.completed", { mode: "payment", payment_status: "paid", metadata: { contributionId: "c1" }, payment_intent: "pi_123", amount_total: 5500 }));
    expect(s).toEqual({ kind: "settle_contribution", contributionId: "c1", paymentIntentId: "pi_123", invoiceId: null, customerEmail: null, customerName: null, amountTotalPennies: 5500, currency: null });
  });

  it("carries the checkout email/name so a guest purchase can attach to an account", () => {
    const s = planSettlement(
      event("checkout.session.completed", {
        mode: "payment",
        payment_status: "paid",
        metadata: { contributionId: "c9" },
        customer_details: { email: "reader@example.org", name: "A Reader" },
      }),
    );
    expect(s).toMatchObject({ kind: "settle_contribution", contributionId: "c9", customerEmail: "reader@example.org", customerName: "A Reader" });
  });

  // An event booking with an optional donation is TWO contributions (the ticket
  // keeps its type, the gift keeps its fund) paid by ONE session. Both ids travel
  // in metadata; the planner has to hand back both or the donation stays pending
  // forever while the money is in the bank.
  it("carries the companion contributions paid by the same session", () => {
    const s = planSettlement(
      event("checkout.session.completed", {
        mode: "payment",
        payment_status: "paid",
        metadata: { contributionId: "ticket1", alsoContributionIds: "gift1,gift2" },
      }),
    );
    expect(s).toMatchObject({ kind: "settle_contribution", contributionId: "ticket1", alsoContributionIds: ["gift1", "gift2"] });
  });

  it("omits companions when there are none, so the ordinary path is unchanged", () => {
    const s = planSettlement(event("checkout.session.completed", { mode: "payment", payment_status: "paid", metadata: { contributionId: "c1" } }));
    expect(s).not.toHaveProperty("alsoContributionIds");
  });

  it("ignores empty entries in the companion list rather than settling \"\"", () => {
    const s = planSettlement(
      event("checkout.session.completed", { mode: "payment", payment_status: "paid", metadata: { contributionId: "c1", alsoContributionIds: " , ,gift1, " } }),
    );
    expect(s).toMatchObject({ alsoContributionIds: ["gift1"] });
  });

  it("takes the id from metadata only: client_reference_id, which anyone can set on a Payment Link, names nothing", () => {
    const s = planSettlement(event("checkout.session.completed", { mode: "payment", payment_status: "paid", client_reference_id: "c2", payment_intent: "pi_9" }));
    expect(s.kind).toBe("ignore");
    const sub = planSettlement(event("checkout.session.completed", { mode: "subscription", subscription: "sub_1", client_reference_id: "m2" }));
    expect(sub).toMatchObject({ kind: "activate_membership", memberId: null });
  });

  it("carries what the Session charged, null when Stripe sent none, for the applier to compare", () => {
    expect(planSettlement(event("checkout.session.completed", { mode: "payment", payment_status: "paid", metadata: { contributionId: "c1" }, amount_total: 4500, currency: "gbp" }))).toMatchObject({ amountTotalPennies: 4500, currency: "gbp" });
    expect(planSettlement(event("checkout.session.completed", { mode: "payment", payment_status: "paid", metadata: { contributionId: "c1" } }))).toMatchObject({ amountTotalPennies: null, currency: null });
    expect(planSettlement(event("checkout.session.completed", { mode: "subscription", subscription: "sub_1", metadata: { memberId: "m1", tierId: "t1" }, amount_total: 6000, currency: "gbp" }))).toMatchObject({ amountTotalPennies: 6000, currency: "gbp" });
  });

  it("reads the id out of an expanded payment_intent object", () => {
    const s = planSettlement(event("checkout.session.completed", { mode: "payment", payment_status: "paid", metadata: { contributionId: "c3" }, payment_intent: { id: "pi_obj" } }));
    expect(s).toMatchObject({ kind: "settle_contribution", paymentIntentId: "pi_obj" });
  });

  it("ignores a payment session with no contribution reference", () => {
    expect(planSettlement(event("checkout.session.completed", { mode: "payment", payment_status: "paid" })).kind).toBe("ignore");
  });

  it("ignores a free (no_payment_required) session", () => {
    expect(planSettlement(event("checkout.session.completed", { mode: "payment", payment_status: "no_payment_required", metadata: { contributionId: "c1" } })).kind).toBe("ignore");
  });
});

describe("planSettlement — subscriptions", () => {
  it("activates a membership from a subscription checkout", () => {
    const s = planSettlement(event("checkout.session.completed", { mode: "subscription", subscription: "sub_1", customer: "cus_1", created: 1_756_000_000, metadata: { memberId: "m1", tierId: "t1" } }));
    // An ordinary join carries NO rejoin marker, and that null is the default
    // that keeps an archived record archived.
    expect(s).toEqual({
      kind: "activate_membership",
      subscriptionId: "sub_1",
      customerId: "cus_1",
      memberId: "m1",
      tierId: "t1",
      rejoinMemberId: null,
      rejoinMarketingOptIn: false,
      occurredAt: new Date(1_756_000_000_000),
      amountTotalPennies: null,
      currency: null,
      owedPennies: null,
      owedCurrency: null,
    });
  });

  it("🛑 carries WHEN THEY PAID, off the session's own `created` and not the delivery", () => {
    // The staleness guard in `applySettlement` measures against this, and the
    // whole point is that it survives a redelivery unchanged: Stripe's "Resend"
    // button replays a session weeks later and `created` still says when the
    // person actually paid. Seconds since the epoch, per Stripe's own type.
    const s = planSettlement(event("checkout.session.completed", { mode: "subscription", subscription: "sub_9", created: 1_700_000_000, metadata: { memberId: "m9", tierId: "t9" } }));
    expect(s.kind).toBe("activate_membership");
    if (s.kind === "activate_membership") expect(s.occurredAt?.toISOString()).toBe("2023-11-14T22:13:20.000Z");
  });

  it("a session with no usable timestamp simply has no floor", () => {
    // `secondsToDate` refuses 0 and anything non-numeric, and the guard treats a
    // null as "no floor" — the behaviour that existed before the field did.
    const s = planSettlement(event("checkout.session.completed", { mode: "subscription", subscription: "sub_10", metadata: { memberId: "m10", tierId: "t10" } }));
    if (s.kind === "activate_membership") expect(s.occurredAt).toBeNull();
  });

  it("carries the rejoin marker off a session the join flow marked", () => {
    // 🛑 The marker is the only thing that can un-archive anybody (see
    // `reinstateIfRejoining`), so this asserts the exact metadata key. Stripe
    // metadata values are strings, hence "1" rather than true.
    const s = planSettlement(
      event("checkout.session.completed", {
        mode: "subscription",
        subscription: "sub_2",
        customer: "cus_2",
        metadata: { memberId: "m2", tierId: "t2", rejoinMemberId: "m2", rejoinMarketingOptIn: "1" },
      }),
    );
    expect(s).toMatchObject({ kind: "activate_membership", memberId: "m2", rejoinMemberId: "m2", rejoinMarketingOptIn: true });
  });

  it("🛑 an invoice can never claim to be a rejoin — it has no session to carry the marker", () => {
    // This is the structural half of the boundary. The stale-mandate case (a
    // late payment on an old subscription an archived person never cancelled)
    // arrives as an invoice, and there is nowhere on it to put a marker even if
    // somebody tried. Its settlement kind has no such field at all.
    const s = planSettlement(event("invoice.payment_succeeded", { id: "in_1", subscription: "sub_old_mandate", lines: { data: [] }, amount_paid: 5000, billing_reason: "subscription_cycle" }));
    expect(s.kind).toBe("renew_membership");
    expect(s).not.toHaveProperty("rejoinMemberId");
  });

  it("ignores a subscription checkout with no subscription id", () => {
    expect(planSettlement(event("checkout.session.completed", { mode: "subscription", metadata: {} })).kind).toBe("ignore");
  });

  it("renews on invoice.payment_succeeded, taking the period end, billing reason and amount", () => {
    const periodEnd = 1_750_000_000;
    const s = planSettlement(event("invoice.payment_succeeded", { id: "in_1", subscription: "sub_1", billing_reason: "subscription_cycle", amount_paid: 5000, lines: { data: [{ period: { end: periodEnd } }] } }));
    expect(s.kind).toBe("renew_membership");
    if (s.kind === "renew_membership") {
      expect(s.subscriptionId).toBe("sub_1");
      expect(s.currentPeriodEnd?.getTime()).toBe(periodEnd * 1000);
      expect(s.billingReason).toBe("subscription_cycle");
      expect(s.amountPaidPennies).toBe(5000);
    }
  });

  it("takes the renewal date from the latest line, not the first: a proration line comes first with the old period's end", () => {
    const oldEnd = 1_750_000_000;
    const newEnd = 1_781_536_000;
    const lines = { data: [{ period: { end: oldEnd } }, { period: { end: newEnd } }] };
    const s = planSettlement(event("invoice.payment_succeeded", { id: "in_1", subscription: "sub_1", billing_reason: "subscription_cycle", amount_paid: 5000, lines }));
    expect(s.kind === "renew_membership" && s.currentPeriodEnd?.getTime()).toBe(newEnd * 1000);
  });

  it("ignores an invoice that isn't tied to a subscription", () => {
    expect(planSettlement(event("invoice.payment_succeeded", { id: "in_2", lines: { data: [] } })).kind).toBe("ignore");
  });

  it("cancels on customer.subscription.deleted", () => {
    const s = planSettlement(event("customer.subscription.deleted", { id: "sub_1", canceled_at: 1_750_000_000, current_period_end: 1_760_000_000 }));
    expect(s.kind).toBe("cancel_membership");
    if (s.kind === "cancel_membership") expect(s.cancelAt?.getTime()).toBe(1_750_000_000 * 1000);
  });

  it("schedules a cancellation when a subscription is set to cancel at period end", () => {
    const s = planSettlement(event("customer.subscription.updated", { id: "sub_1", cancel_at_period_end: true, current_period_end: 1_760_000_000 }));
    expect(s.kind).toBe("cancel_membership");
    if (s.kind === "cancel_membership") expect(s.cancelAt?.getTime()).toBe(1_760_000_000 * 1000);
  });

  it("reads the period end off the item, where the pinned API version puts it", () => {
    // `2026-05-27.dahlia`: no `current_period_end` on the Subscription. A cancel
    // at period end made in the Stripe Dashboard arrives in this shape.
    const s = planSettlement(event("customer.subscription.updated", { id: "sub_1", cancel_at_period_end: true, items: { data: [{ current_period_end: 1_760_000_000 }] } }));
    expect(s.kind).toBe("cancel_membership");
    if (s.kind === "cancel_membership") expect(s.cancelAt?.getTime()).toBe(1_760_000_000 * 1000);
  });

  it("resumes when a pending cancellation is turned back off", () => {
    const s = planSettlement(event("customer.subscription.updated", { id: "sub_1", cancel_at_period_end: false }));
    expect(s.kind).toBe("resume_membership");
    if (s.kind === "resume_membership") expect(s.subscriptionId).toBe("sub_1");
  });

  it("flags a failed renewal payment", () => {
    const s = planSettlement(event("invoice.payment_failed", { id: "in_3", subscription: "sub_1" }));
    expect(s.kind).toBe("payment_failed");
    expect(s).toMatchObject({ subscriptionId: "sub_1", invoiceId: "in_3" });
  });

  it("ignores a failed invoice with no subscription", () => {
    expect(planSettlement(event("invoice.payment_failed", { id: "in_4" })).kind).toBe("ignore");
  });
});

/**
 * THE OFF-SESSION RENEWAL THAT NEITHER SUCCEEDS NOR FAILS.
 *
 * 🛑 EVERY ON-SESSION FLOW HARBOUR HAS GOES THROUGH HOSTED CHECKOUT, which does
 * 3D Secure itself while the member is sitting there, so no journey through the
 * site produces this case.
 * A RENEWAL has nobody at the keyboard: if the card's issuer wants
 * authentication, Stripe leaves the invoice `open` with its PaymentIntent in
 * `requires_action` and sends `invoice.payment_action_required` instead of a
 * failure ("Requires action", docs.stripe.com/billing/subscriptions/overview).
 *
 * Unhandled, it is silent at every level: no failure flag, no email, and an
 * account card still promising an automatic renewal that has already stalled.
 */
describe("planSettlement — a renewal waiting on the member's bank (3D Secure)", () => {
  it("carries the invoice and the page the member has to open", () => {
    const s = planSettlement(
      event("invoice.payment_action_required", { id: "in_3ds", subscription: "sub_1", hosted_invoice_url: "https://invoice.stripe.com/i/acct_1/live_abc" }),
    );
    expect(s.kind).toBe("payment_action_required");
    if (s.kind === "payment_action_required") {
      expect(s.subscriptionId).toBe("sub_1");
      // The once-only key: Stripe re-sends this event on every retry that still
      // needs the member, and each of those must not be a second email.
      expect(s.invoiceId).toBe("in_3ds");
      // 🛑 `hosted_invoice_url`, THE FIELD NAME VERIFIED AGAINST STRIPE'S OWN
      // REFERENCE: "The URL for the hosted invoice page, which allows customers
      // to view and pay an invoice" (docs.stripe.com/api/invoices/object). It is
      // the whole of the ask — Harbour loads no Stripe.js, so Stripe's page is
      // the only place the authentication can happen.
      expect(s.hostedInvoiceUrl).toBe("https://invoice.stripe.com/i/acct_1/live_abc");
    }
  });

  it("is not a payment_failed, and that distinction is the member's advice", () => {
    // The two events are one letter apart in the Dashboard's list and opposite
    // in what they ask of somebody: "update your card" is wrong for a card that
    // works, and sends them off to replace a card that would have gone through.
    const s = planSettlement(event("invoice.payment_action_required", { id: "in_3ds", subscription: "sub_1", hosted_invoice_url: "https://invoice.stripe.com/i/x" }));
    expect(s.kind).not.toBe("payment_failed");
  });

  it("survives an invoice Stripe has not finalized, which is when the URL is null", () => {
    // Stripe's own words on the field: "If the invoice has not been finalized
    // yet, this will be null." The settlement still records the ask and still
    // tells the office; it simply has no button to offer, and the applier's send
    // is what declines to email a link that does not exist.
    const s = planSettlement(event("invoice.payment_action_required", { id: "in_draft", subscription: "sub_1" }));
    expect(s.kind).toBe("payment_action_required");
    if (s.kind === "payment_action_required") expect(s.hostedInvoiceUrl).toBeNull();
  });

  it("ignores an action-required invoice with no subscription", () => {
    // Only a subscription invoice is a membership renewal. A one-off invoice
    // needing authentication is not a state Harbour can produce.
    expect(planSettlement(event("invoice.payment_action_required", { id: "in_5" })).kind).toBe("ignore");
  });
});

describe("payment disputes", () => {
  const fields = { id: "du_1", payment_intent: "pi_1", amount: 5000, currency: "gbp" };
  it("distinguishes an opening, a win and a loss", () => {
    expect(planSettlement(event("charge.dispute.created", fields))).toEqual({
      kind: "record_dispute", disputeId: "du_1", paymentIntentId: "pi_1", amountPennies: 5000, outcome: "open",
    });
    for (const status of ["won", "lost"]) {
      expect(planSettlement(event("charge.dispute.closed", { ...fields, status }))).toMatchObject({ kind: "record_dispute", outcome: status });
    }
    expect(planSettlement(event("charge.dispute.closed", { ...fields, status: "unknown" })).kind).toBe("ignore");
    expect(planSettlement(event("charge.dispute.created", { ...fields, payment_intent: null })).kind).toBe("ignore");
  });
});

describe("planSettlement — refunds issued in the Stripe dashboard", () => {
  // The Sales report's own note tells staff a flagged payment "needs attention
  // in Stripe". A refund made there has to reach the contribution, or it looks
  // fully collected and Net overstates income permanently.
  it("records a full dashboard refund against the payment intent", () => {
    const s = planSettlement(
      event("charge.refunded", { id: "ch_1", payment_intent: "pi_1", amount: 5000, amount_refunded: 5000, refunds: { data: [{ id: "re_1" }] } }),
    );
    expect(s.kind).toBe("record_refund");
    if (s.kind === "record_refund") {
      expect(s.paymentIntentId).toBe("pi_1");
      expect(s.refundedPennies).toBe(5000);
      expect(s.refundId).toBe("re_1");
    }
  });

  it("uses the RUNNING TOTAL refunded, so a second partial doesn't overwrite the first", () => {
    // Stripe sends amount_refunded as the cumulative figure on the charge. Storing
    // the individual refund amount instead would make two £10 partials read as £10.
    const s = planSettlement(event("charge.refunded", { id: "ch_2", payment_intent: "pi_2", amount: 5000, amount_refunded: 2000 }));
    if (s.kind === "record_refund") expect(s.refundedPennies).toBe(2000);
    const second = planSettlement(event("charge.refunded", { id: "ch_2", payment_intent: "pi_2", amount: 5000, amount_refunded: 4000 }));
    if (second.kind === "record_refund") expect(second.refundedPennies).toBe(4000);
  });

  it("accepts an expanded payment_intent object, not just the id", () => {
    const s = planSettlement(event("charge.refunded", { id: "ch_3", payment_intent: { id: "pi_3" }, amount_refunded: 100 }));
    if (s.kind === "record_refund") expect(s.paymentIntentId).toBe("pi_3");
  });

  it("ignores a charge with nothing actually refunded, or no payment intent", () => {
    expect(planSettlement(event("charge.refunded", { id: "ch_4", payment_intent: "pi_4", amount_refunded: 0 })).kind).toBe("ignore");
    expect(planSettlement(event("charge.refunded", { id: "ch_5", amount_refunded: 500 })).kind).toBe("ignore");
  });
});

describe("planSettlement — the card on file changing", () => {
  // 🛑 HARBOUR HEARS ABOUT A CARD IT DID NOT CAPTURE ITSELF. A member pressing
  // "Update payment method" in the Billing Portal produces
  // `payment_method.attached`; without it the account page would name the old
  // card until the next renewal invoice, and the card-expiring email would read
  // the OLD card's expiry.
  const card = { brand: "visa", last4: "4242", exp_month: 10, exp_year: 2027 };

  it("records the card a member added in the portal", () => {
    const s = planSettlement(event("payment_method.attached", { id: "pm_1", type: "card", customer: "cus_1", card }));
    // 🛑 THE PAYMENT METHOD'S OWN ID RIDES WITH IT, and it is not decoration:
    // the applier asks Stripe whether this is the method the subscription
    // actually collects on before it overwrites the card the member is shown.
    // Without it, an `automatically_updated` for a SUPERSEDED card arriving
    // after the new one was attached would write the old card back over it.
    expect(s).toEqual({ kind: "record_card", customerId: "cus_1", paymentMethodId: "pm_1", brand: "visa", last4: "4242", expMonth: 10, expYear: 2027 });
  });

  it("records the networks reissuing a card, which is how most cards actually change", () => {
    // Stripe runs the account updater on the Society's account automatically, so this
    // is the ORDINARY end of a card's life. Same settlement, because the fact is
    // the same fact.
    const s = planSettlement(event("payment_method.automatically_updated", { id: "pm_1", type: "card", customer: "cus_1", card: { ...card, last4: "4444", exp_year: 2030 } }));
    expect(s).toMatchObject({ kind: "record_card", customerId: "cus_1", last4: "4444", expMonth: 10, expYear: 2030 });
  });

  it("accepts an expanded customer object, not just the id", () => {
    const s = planSettlement(event("payment_method.attached", { id: "pm_2", type: "card", customer: { id: "cus_2" }, card }));
    if (s.kind === "record_card") expect(s.customerId).toBe("cus_2");
  });

  it("ignores a payment method with no customer — there is nobody to file it against", () => {
    expect(planSettlement(event("payment_method.attached", { id: "pm_3", type: "card", customer: null, card })).kind).toBe("ignore");
  });

  it("ignores a payment method that is not a card, rather than blanking the one on file", () => {
    // The event fires for every type Stripe supports. A bank-debit mandate has no
    // `card` at all, and writing its absence over a live card would empty the
    // account page's payment line and the expiry with it.
    const s = planSettlement(event("payment_method.attached", { id: "pm_4", type: "bacs_debit", customer: "cus_4", bacs_debit: { last4: "2345" } }));
    expect(s).toEqual({ kind: "ignore", reason: "payment method of type bacs_debit, which is not a card" });
  });
});

/**
 * 🛑 WHERE THE SUBSCRIPTION ID LIVES ON AN INVOICE.
 *
 * Every invoice branch is a membership renewal only because it can name a
 * subscription — and the pinned SDK (stripe@22.2.0, the `2026-05-27.dahlia` API
 * version this module sends) has NO top-level `subscription` on the Invoice
 * object. It is `parent.subscription_details.subscription`. Read from the top
 * level only, a real delivery answers null, `planSettlement` returns `ignore`,
 * and no renewal, failure or 3D Secure ask settles — silently, because `ignore`
 * is a 200.
 *
 * A test that hand-builds its invoice in the old top-level shape agrees with
 * code reading that shape and proves nothing. So these assert the new shape,
 * and the old one alongside it.
 */
describe("planSettlement — an invoice names its subscription in the parent", () => {
  const dahlia = (over: Record<string, unknown> = {}) => ({
    id: "in_dahlia",
    parent: { type: "subscription_details", subscription_details: { subscription: "sub_dahlia", metadata: { memberId: "m-1", tierId: "t-1" } } },
    billing_reason: "subscription_create",
    amount_paid: 5000,
    lines: { data: [{ period: { end: 1893456000 } }] },
    created: 1757000000,
    customer: "cus_dahlia",
    ...over,
  });

  it("finds the subscription on `parent.subscription_details`, which is where this API version puts it", () => {
    const s = planSettlement(event("invoice.payment_succeeded", dahlia()));
    expect(s.kind).toBe("renew_membership");
    if (s.kind === "renew_membership") expect(s.subscriptionId).toBe("sub_dahlia");
  });

  it("still finds it at the top level, so a payload from an older endpoint version settles too", () => {
    const s = planSettlement(event("invoice.payment_succeeded", { id: "in_old", subscription: "sub_old", billing_reason: "subscription_cycle" }));
    if (s.kind === "renew_membership") expect(s.subscriptionId).toBe("sub_old");
  });

  it("carries the member and tier Stripe snapshots off the subscription's metadata", () => {
    // 🛑 THIS IS HOW A FIRST INVOICE THAT OVERTOOK ITS CHECKOUT SESSION FINDS ITS
    // MEMBER. `createMembershipCheckout` puts these on `subscription_data.metadata`
    // and Stripe copies them onto the invoice at finalization — *"an immutable
    // snapshot of the subscription metadata"*. Without them the applier has
    // nothing to adopt the subscription with.
    const s = planSettlement(event("invoice.payment_succeeded", dahlia()));
    if (s.kind === "renew_membership") {
      expect(s.subscriptionMemberId).toBe("m-1");
      expect(s.subscriptionTierId).toBe("t-1");
      expect(s.customerId).toBe("cus_dahlia");
      // The staleness floor the adoption hands to `activate_membership` — the
      // same guard a Checkout Session's own `created` provides.
      expect(s.occurredAt).toEqual(new Date(1757000000 * 1000));
    }
  });

  it("finds it on a failed and an action-required invoice too", () => {
    expect(planSettlement(event("invoice.payment_failed", dahlia())).kind).toBe("payment_failed");
    expect(planSettlement(event("invoice.payment_action_required", dahlia())).kind).toBe("payment_action_required");
  });
});

/**
 * 🛑 A SIGNED EVENT IS NOT A SAFE URL (security review, S2).
 *
 * `hosted_invoice_url` is stored on the membership, rendered as an `href` on the
 * account card, and sent as the button of a Society-branded email. The webhook
 * signature proves the event came from the Stripe account; it proves nothing at
 * all about the string in that field. Anything able to put an arbitrary URL on a
 * correctly-signed invoice would be phishing the Society's own members in the
 * Society's own voice.
 */
describe("planSettlement — only Stripe's own invoice page is kept", () => {
  const ask = (url: unknown) => planSettlement(event("invoice.payment_action_required", { id: "in_x", subscription: "sub_1", hosted_invoice_url: url }));

  it("keeps a genuine invoice.stripe.com page", () => {
    const s = ask("https://invoice.stripe.com/i/acct_1/live_abc");
    if (s.kind === "payment_action_required") expect(s.hostedInvoiceUrl).toBe("https://invoice.stripe.com/i/acct_1/live_abc");
  });

  it("drops anything else, and the ask is still recorded", () => {
    for (const hostile of [
      "https://evil.example.com/phish",
      // The lookalikes an allow-list has to survive: a subdomain, a prefix, and
      // a scheme that renders the same to a reader.
      "https://invoice.stripe.com.evil.example/i/x",
      "https://notinvoice.stripe.com/i/x",
      "http://invoice.stripe.com/i/x",
      "javascript:alert(1)",
    ]) {
      const s = ask(hostile);
      // 🛑 THE ASK SURVIVES, THE LINK DOES NOT. A null URL is a state this path
      // already handles honestly: the row is stamped, the office gets its audit
      // entry, and the member's email is withheld because there is nowhere to
      // send them — which is the same branch a not-yet-finalized invoice takes.
      expect(s.kind, hostile).toBe("payment_action_required");
      if (s.kind === "payment_action_required") expect(s.hostedInvoiceUrl, hostile).toBeNull();
    }
  });
});

/**
 * The two ways a stalled renewal ends without being paid. Neither is a
 * subscription event — Stripe: *"Voided invoices don't affect subscription
 * status"*, and marking one uncollectible *"transitions the subscription to
 * active"* — so without these, an office dealing with a stuck 3D Secure
 * invoice by hand produces nothing Harbour can hear.
 */
describe("planSettlement — an invoice that is open no longer", () => {
  it("reads a void as the end of that invoice's ask", () => {
    const s = planSettlement(event("invoice.voided", { id: "in_void", subscription: "sub_1" }));
    expect(s).toEqual({ kind: "invoice_no_longer_open", subscriptionId: "sub_1", invoiceId: "in_void", reason: "voided" });
  });

  it("reads a write-off the same way", () => {
    const s = planSettlement(event("invoice.marked_uncollectible", { id: "in_bad", subscription: "sub_1" }));
    expect(s).toEqual({ kind: "invoice_no_longer_open", subscriptionId: "sub_1", invoiceId: "in_bad", reason: "uncollectible" });
  });

  it("ignores one that belongs to no subscription — a one-off invoice is not a renewal", () => {
    expect(planSettlement(event("invoice.voided", { id: "in_oneoff" })).kind).toBe("ignore");
  });
});

describe("planSettlement — a subscription update carries what it changed to", () => {
  it("reads the status and the latest invoice, which is how a resumption is told from a dunning update", () => {
    const s = planSettlement(event("customer.subscription.updated", { id: "sub_1", cancel_at_period_end: false, status: "past_due", latest_invoice: "in_9" }));
    expect(s).toEqual({ kind: "resume_membership", subscriptionId: "sub_1", status: "past_due", latestInvoiceId: "in_9", occurredAt: null });
  });

  it("carries the event's own time, which orders it against the others for that subscription", () => {
    const e = { ...event("customer.subscription.updated", { id: "sub_1", cancel_at_period_end: false, status: "active" }), created: 1_790_000_000 } as Stripe.Event;
    const s = planSettlement(e);
    expect(s.kind === "resume_membership" && s.occurredAt?.getTime()).toBe(1_790_000_000 * 1000);
  });

  it("marks a pending cancel on a failing renewal as unpaid, so its end date is capped", () => {
    const failing = planSettlement(event("customer.subscription.updated", { id: "sub_1", cancel_at_period_end: true, current_period_end: 1893456000, status: "past_due" }));
    expect(failing.kind === "cancel_membership" && failing.unpaid).toBe(true);
    const paid = planSettlement(event("customer.subscription.updated", { id: "sub_1", cancel_at_period_end: true, current_period_end: 1893456000, status: "active" }));
    expect(paid.kind === "cancel_membership" && paid.unpaid).toBe(false);
  });

  it("still reads a pending cancel as a cancellation", () => {
    const s = planSettlement(event("customer.subscription.updated", { id: "sub_1", cancel_at_period_end: true, current_period_end: 1893456000, status: "active" }));
    expect(s.kind).toBe("cancel_membership");
  });
});

/**
 * 🛑 THE CARD COLUMNS ARE THE ONLY ONES WRITTEN STRAIGHT FROM AN EVENT PAYLOAD,
 * and they are read back as facts: the account page prints them, and
 * `collectDueCardExpiryReminders` decides from the expiry whether to warn
 * somebody. A correctly-signed event with `exp_year: 99999` would be a card that
 * never expires and a warning that never fires.
 */
describe("planSettlement — the card fields are validated, not just copied", () => {
  const pm = (card: Record<string, unknown>) => planSettlement(event("payment_method.attached", { id: "pm_v", type: "card", customer: "cus_1", card }));

  it("drops a nonsense expiry rather than storing it", () => {
    const s = pm({ brand: "visa", last4: "4242", exp_month: 13, exp_year: 99999 });
    if (s.kind === "record_card") {
      expect(s.expMonth).toBeNull();
      expect(s.expYear).toBeNull();
      // The rest of the card is still true and still worth having: a null expiry
      // is the ordinary state of every card captured before the expiry column
      // existed, and the reminder treats it as "nothing to say".
      expect(s.last4).toBe("4242");
    }
  });

  it("drops a last four that is not four digits, and a brand Stripe does not issue", () => {
    const s = pm({ brand: "definitely-a-bank", last4: "oops", exp_month: 10, exp_year: 2030 });
    if (s.kind === "record_card") {
      expect(s.brand).toBeNull();
      expect(s.last4).toBeNull();
      expect(s.expYear).toBe(2030);
    }
  });

  it("keeps every brand Stripe documents", () => {
    for (const brand of ["amex", "cartes_bancaires", "diners", "discover", "eftpos_au", "jcb", "link", "mastercard", "unionpay", "visa", "unknown"]) {
      const s = pm({ brand, last4: "4242", exp_month: 1, exp_year: new Date().getUTCFullYear() + 3 });
      if (s.kind === "record_card") expect(s.brand, brand).toBe(brand);
    }
  });
});

describe("planSettlement — everything else", () => {
  it("ignores unhandled event types", () => {
    const s = planSettlement(event("payment_intent.created", {}));
    expect(s).toEqual({ kind: "ignore", reason: "unhandled event payment_intent.created" });
  });
});
