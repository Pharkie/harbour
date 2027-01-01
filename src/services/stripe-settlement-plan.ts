import type Stripe from "stripe";

// ── Settlement: the pure planner ─────────────────────────────────────────────
// A Stripe event to the database change it means, with no database; the
// applier (`applySettlement`, stripe-settlement.ts) writes it.

/** What a webhook event means for our data — decided purely, applied separately. */
export type Settlement =
  | {
      kind: "settle_contribution";
      contributionId: string;
      /** Other contributions paid by the SAME Checkout Session — an optional
       *  donation added to an event booking is its own row in the ledger (its own
       *  type, its own fund) but one payment. Settled together or not at all. */
      alsoContributionIds?: string[];
      paymentIntentId: string | null;
      invoiceId: string | null;
      /** From Stripe Checkout's collected details — attaches a GUEST purchase
       *  (contribution.memberId null) to a found-or-created account. */
      customerEmail: string | null;
      customerName: string | null;
      /** What the Session charged, in pence (`amount_total`): what goes back
       *  when a UKCP fee already paid is paid a second time. */
      amountTotalPennies?: number | null;
      /** The Session's `currency`. `planSettlement` always sets both, null when
       *  Stripe sent none, and the applier refuses a null; a settlement built by
       *  hand may leave them out (`undefined`), which skips the comparison. */
      currency?: string | null;
    }
  | {
      kind: "activate_membership";
      invoiceId?: string | null;
      joinAttemptId?: string;
      /** A signed-out join form\'s marketing box, on a payment that has arrived. */
      joinMarketing?: boolean;
      joinTickedAt?: Date;
      subscriptionId: string;
      customerId: string | null;
      memberId: string | null;
      tierId: string | null;
      /**
       * 🛑 THE REJOIN MARKER — the one thing that can un-archive somebody, and
       * it exists ONLY on this settlement kind. See `applySettlement` below.
       * Null on every ordinary join and renewal.
       */
      rejoinMemberId: string | null;
      /** The marketing tick from the rejoin form, as a fresh consent. */
      rejoinMarketingOptIn: boolean;
      /**
       * WHEN THE PERSON PAID: the Checkout Session's own `created`, not the
       * delivery time. Optional because a settlement can be built by hand (the
       * success-redirect claim, the tests); absent means "no floor". See the
       * staleness guard in `applySettlement`.
       */
      occurredAt?: Date | null;
      /** What the Session charged and in which currency, compared with the
       *  tier's price before anything is activated (see `settle_contribution`). */
      amountTotalPennies?: number | null;
      currency?: string | null;
      /** What the Session was opened to charge, written into its metadata by this
       *  server (`createMembershipCheckout`). Compared with the charge in place of
       *  the tier's CURRENT price, so a price change while somebody was paying
       *  does not refuse them. Null on a Session without it (the tier's price is
       *  then what is owed). */
      owedPennies?: number | null;
      owedCurrency?: string | null;
    }
  | {
      /**
       * A migrated member saved a card through hosted Checkout in `setup` mode,
       * and that card is to start funding the membership they already hold —
       * from its EXISTING renewal date, so nothing is charged today.
       *
       * The three ids are everything the applier needs: the SetupIntent holds
       * the payment method, the Customer is the one Checkout just made, and the
       * member id says whose membership it belongs to.
       */
      kind: "start_autorenewal";
      setupIntentId: string;
      customerId: string;
      memberId: string | null;
    }
  | {
      kind: "renew_membership";
      subscriptionId: string;
      currentPeriodEnd: Date | null;
      invoiceId: string | null;
      billingReason: string | null;
      amountPaidPennies: number | null;
      /** The invoice's currency, and what the subscription's metadata says it was
       *  opened to charge: both are handed to an adopted activation, which is
       *  checked like the Session's. */
      currency?: string | null;
      subscriptionOwedPennies?: number | null;
      subscriptionOwedCurrency?: string | null;
      /**
       * The Stripe customer the invoice was billed to — a second way to find
       * whose membership this is when the row does not yet carry the
       * subscription. Null on an invoice with no customer.
       *
       * These four are OPTIONAL for the same reason as `activate_membership`'s
       * `occurredAt`: a settlement built by hand omits them, and absent means "no
       * adoption to attempt".
       */
      customerId?: string | null;
      /**
       * 🛑 THE MEMBER AND TIER OFF THE SUBSCRIPTION'S OWN METADATA, and they
       * exist so a FIRST invoice that overtakes its Checkout Session can still be
       * settled. See the `renew_membership` applier. Both null for a subscription
       * Harbour did not create.
       */
      subscriptionMemberId?: string | null;
      subscriptionTierId?: string | null;
      joinAttemptId?: string;
      /** A signed-out join form\'s marketing box, on a payment that has arrived. */
      joinMarketing?: boolean;
      joinTickedAt?: Date;
      /** The invoice's `created` — the staleness floor the adoption path hands to
       *  `activate_membership`, the same guard a Checkout Session gets. */
      occurredAt?: Date | null;
      /** When the invoice was PAID (`status_transitions.paid_at`): the date the
       *  membership payment is entered in the ledger under. A 3D Secure renewal
       *  can be paid days after its invoice was created. */
      paidAt?: Date | null;
    }
  /**
   * The subscription will end (`customer.subscription.updated` with
   * `cancel_at_period_end`) or has ended (`.deleted`, `ended`).
   *
   * `unpaid`: Stripe's subscription is not collecting (`past_due`, `unpaid`),
   * so the period end it carries is one nobody has paid for, and the applier
   * caps the end date at the row's own paid-through date.
   *
   * `occurredAt`: the event's `created`, which orders it against the other
   * subscription events (`staleSubscriptionEvent`). Absent on a hand-built
   * settlement, which is applied as it comes.
   */
  | { kind: "cancel_membership"; subscriptionId: string; cancelAt: Date | null; unpaid?: boolean; ended?: boolean; retriesExhausted?: boolean; occurredAt?: Date | null }
  /**
   * Auto-renewal turned back on before the period ends: clear the pending cancel.
   *
   * `status` and `latestInvoiceId` come off the event's subscription; see the
   * applier for why a status change is not a payment, and why a subscription
   * pointing at a DIFFERENT invoice supersedes the confirmation the row was
   * asking for. Optional: a hand-built settlement makes no claim about either.
   */
  | { kind: "resume_membership"; subscriptionId: string; status?: string | null; latestInvoiceId?: string | null; occurredAt?: Date | null }
  /**
   * An invoice that was open is open no longer, and NOBODY PAID IT: voided in
   * the Dashboard, or marked uncollectible.
   *
   * 🛑 IT EXISTS FOR ONE ROW: the confirm-your-renewal ask. Neither is a
   * subscription event (Stripe: *"Voided invoices don't affect subscription
   * status"*; marking one uncollectible *"transitions the subscription to
   * active"*), so without this a stalled 3D Secure invoice dealt with in the
   * Dashboard would leave "Confirm your renewal" pointing at an unpayable
   * invoice, and `collectDueMembershipReminders` and
   * `collectDueCardExpiryReminders` skip a member while that flag is set.
   */
  | { kind: "invoice_no_longer_open"; subscriptionId: string; invoiceId: string | null; reason: "voided" | "uncollectible" }
  /** A renewal charge failed (Stripe is retrying) — flag it + remind the member. */
  | { kind: "payment_failed"; subscriptionId: string; invoiceId?: string | null }
  /**
   * A renewal Stripe could not take on its own because the card's ISSUER wants
   * the member to authenticate it — 3D Secure, off-session.
   *
   * 🛑 NOT A FAILURE, AND THAT IS THE WHOLE POINT. Stripe leaves the invoice
   * `open` with its PaymentIntent in `requires_action` (docs.stripe.com/billing/
   * subscriptions/overview, "Requires action"), so nothing has gone wrong with
   * the card and "update your card" would be the wrong advice. What is needed is
   * the member, once, on Stripe's own page.
   *
   * The invoice id is the once-only key — Stripe re-sends this event on each
   * retry that still needs action — and `hostedInvoiceUrl` is the page. It is
   * nullable because Stripe's own field is: "If the invoice has not been
   * finalized yet, this will be null" (docs.stripe.com/api/invoices/object). A
   * settlement with no URL still records the ask and still tells the office; it
   * simply has no button to offer, which is honest.
   */
  | { kind: "payment_action_required"; subscriptionId: string; invoiceId: string | null; hostedInvoiceUrl: string | null }
  /**
   * Money went back to the payer. Harbour's own refund path records itself, so
   * this is for refunds issued OUTSIDE Harbour, in the Stripe dashboard (where
   * the Sales report's "needs attention in Stripe" note sends staff). Without it
   * the contribution stays `succeeded` with no refund amount, overstating Net.
   */
  | { kind: "record_dispute"; disputeId: string; paymentIntentId: string; amountPennies: number; outcome: "open" | "won" | "lost" }
  | { kind: "record_refund"; paymentIntentId: string; refundedPennies: number; refundId: string | null }
  /**
   * What became of one refund after it was made. `contributionId` and `claimId`
   * are what Harbour wrote on its own refunds (`refundContribution`), null on
   * one made in the Dashboard.
   */
  | { kind: "record_refund_outcome"; outcome: "failed" | "succeeded"; paymentIntentId: string; refundId: string; amountPennies: number; contributionId: string | null; claimId: string | null; reason: string | null }
  /**
   * The card on file changed: the member replaced it in the Billing Portal, or
   * the networks reissued it and Stripe updated it.
   *
   * 🛑 IT EXISTS SO THE EXPIRING-CARD NOTICE CAN BE TRUE: the notice sent a month
   * ahead is only worth sending if the expiry it reads is the CURRENT card's.
   * `customer.subscription.updated` does not report a card change; Stripe's
   * portal guide lists `payment_method.attached` for it
   * (https://docs.stripe.com/customer-management/integrate-customer-portal).
   *
   * Everything needed is on the event's own PaymentMethod, so this settlement
   * makes no Stripe call. `customerId` finds the member through
   * `members.stripe_customer_id`.
   */
  | {
      kind: "record_card";
      customerId: string;
      /** WHICH payment method the event is about, so the applier can ask whether
       *  it is the one that actually collects. See the applier. Optional: absent
       *  names no method, so there is nothing to check it against. */
      paymentMethodId?: string | null;
      brand: string | null;
      last4: string | null;
      expMonth: number | null;
      expYear: number | null;
    }
  /**
   * An event booking's buyer left Stripe's page without paying and the hold on
   * their places ran out (lib/event-seat-hold.ts). Every contribution the Session
   * carried, ticket first, so a gift added to the booking goes with it.
   */
  | { kind: "release_expired_booking"; contributionIds: string[]; sessionId: string | null }
  | { kind: "ignore"; reason: string };

export const asString = (v: unknown): string | null => (typeof v === "string" ? v : null);
// Stripe expresses an expandable field as either the id string or the object.
export const idOf = (v: unknown): string | null => (typeof v === "string" ? v : v && typeof v === "object" && "id" in v ? asString((v as { id: unknown }).id) : null);
export const secondsToDate = (v: unknown): Date | null => (typeof v === "number" && v > 0 ? new Date(v * 1000) : null);

/**
 * 🛑 WHICH SUBSCRIPTION AN INVOICE BELONGS TO. At the pinned API version
 * (`2026-05-27.dahlia`, stripe@22.2.0) the Invoice has no top-level
 * `subscription`: it is `invoice.parent.subscription_details.subscription`.
 * Reading only the old field would answer null for every invoice event, and
 * `planSettlement` would `ignore` (a silent 200) every renewal, failure and
 * 3D Secure ask. Tests that hand-build invoices with a top-level
 * `subscription` would not notice.
 *
 * Both shapes are read, newest first, so a redelivery of an old-version
 * payload still settles.
 */
function invoiceSubscriptionId(inv: Stripe.Invoice): string | null {
  const parent = (inv as unknown as { parent?: { subscription_details?: { subscription?: unknown } | null } | null }).parent;
  return idOf(parent?.subscription_details?.subscription) ?? idOf((inv as unknown as { subscription?: unknown }).subscription);
}

function joinMarketingOf(meta: unknown): { joinMarketing?: boolean; joinTickedAt?: Date } {
  const m = meta as Record<string, unknown> | null | undefined;
  const v = m?.joinMarketingOptIn;
  if (v !== "1" && v !== "0") return {};
  const at = v === "1" ? new Date(String(m?.joinTickedAt ?? "")) : null;
  return { joinMarketing: v === "1", ...(at && !Number.isNaN(at.getTime()) ? { joinTickedAt: at } : {}) };
}

/**
 * The subscription's metadata as it stood when the invoice was finalized —
 * Stripe's words for the field: *"Becomes an immutable snapshot of the
 * subscription metadata at the time of invoice finalization"*.
 *
 * 🛑 THIS IS HOW AN INVOICE THAT OVERTAKES ITS CHECKOUT SESSION STILL KNOWS
 * WHOSE IT IS. `createMembershipCheckout` puts `{ memberId, tierId }` on
 * `subscription_data.metadata`, so the invoice carries the same ids, minted by
 * this server and arriving over a signature-verified event. See
 * `renew_membership` in `applySettlement`.
 */
function invoiceSubscriptionMetadata(inv: Stripe.Invoice): Record<string, unknown> {
  const parent = (inv as unknown as { parent?: { subscription_details?: { metadata?: unknown } | null } | null }).parent;
  const meta = parent?.subscription_details?.metadata;
  return meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
}

/**
 * 🛑 ONLY STRIPE'S OWN INVOICE PAGE MAY BE STORED, EMAILED OR RENDERED AS A LINK.
 * `hosted_invoice_url` lands in `memberships.payment_action_url`, which the
 * account card and `membership-confirm-renewal` render as links. A webhook
 * signature proves the event came from the Stripe account, not that the string
 * is Stripe's; anything that could put an arbitrary URL on a signed invoice (a
 * compromised Dashboard session, a restricted key, a later integration) would
 * phish members from the Society's own email.
 *
 * A rejected URL becomes null: the ask is still recorded and audited, and
 * `sendRenewalConfirmationAsk` sends nothing without a page to link to.
 */
const STRIPE_HOSTED_INVOICE = /^https:\/\/invoice\.stripe\.com\//;
const hostedInvoicePage = (v: unknown): string | null => {
  const url = asString(v);
  return url && STRIPE_HOSTED_INVOICE.test(url) ? url : null;
};

/**
 * The card brands Stripe documents on `PaymentMethod.Card.brand` — read off the
 * pinned SDK's own comment (stripe@22.2.0, `esm/resources/PaymentMethods.d.ts`:
 * *"Card brand. Can be `amex`, `cartes_bancaires`, `diners`, `discover`,
 * `eftpos_au`, `jcb`, `link`, `mastercard`, `unionpay`, `visa` or `unknown`"*),
 * where the TYPE is a bare `string`.
 */
const CARD_BRANDS = new Set(["amex", "cartes_bancaires", "diners", "discover", "eftpos_au", "jcb", "link", "mastercard", "unionpay", "visa", "unknown"]);

/**
 * 🛑 THE CARD COLUMNS ARE VALIDATED BECAUSE THEY ARE READ BACK AS FACTS. A
 * signed `payment_method.attached` is the only event whose payload lands in
 * `memberships.card_*` without an authenticated retrieve, and those columns
 * drive the account page and `collectDueCardExpiryReminders`: `exp_year: 99999`
 * would be a card that never expires, `last4: "oops"` a sentence sent to a
 * member.
 *
 * A field that fails is null, never a guess; both readers treat null as
 * "nothing to say".
 */
const cardBrand = (v: unknown): string | null => {
  const brand = asString(v);
  return brand && CARD_BRANDS.has(brand) ? brand : null;
};
const cardLast4 = (v: unknown): string | null => {
  const last4 = asString(v);
  return last4 && /^\d{4}$/.test(last4) ? last4 : null;
};
const cardExpMonth = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 12 ? v : null);
/** A four-digit year, this one or one Stripe could plausibly still be holding.
 *  Stripe's own field is "four-digit"; the window is generous on purpose — the
 *  point is to reject nonsense, not to second-guess an issuer. */
const cardExpYear = (v: unknown): number | null => {
  const thisYear = new Date().getUTCFullYear();
  return typeof v === "number" && Number.isInteger(v) && v >= thisYear - 25 && v <= thisYear + 25 ? v : null;
};

/** `owedPennies` off metadata this server wrote: whole pence, else null. */
const owedPenniesOf = (meta: unknown): number | null => {
  const raw = asString((meta as { owedPennies?: unknown } | null | undefined)?.owedPennies);
  return raw != null && /^\d{1,9}$/.test(raw) ? Number(raw) : null;
};

/**
 * Map a Stripe event to the single DB change it implies. PURE — no I/O — so the
 * branch logic is unit-tested against hand-built events. Unhandled events are an
 * explicit `ignore` (Stripe sends many we don't care about).
 */
export function planSettlement(event: Stripe.Event): Settlement {
  switch (event.type) {
    case "checkout.session.completed": {
      const s = event.data.object as Stripe.Checkout.Session;
      // 🛑 BEFORE THE `no_payment_required` GUARD BELOW. A setup-mode session takes
      // no money, so Stripe sends it with `payment_status: "no_payment_required"`,
      // and the guard would silently ignore every card a member adds.
      if (s.mode === "setup") {
        const setupIntentId = idOf(s.setup_intent);
        const customerId = idOf(s.customer);
        if (!setupIntentId || !customerId) return { kind: "ignore", reason: "setup session without a setup intent or a customer" };
        return { kind: "start_autorenewal", setupIntentId, customerId, memberId: asString(s.metadata?.memberId) };
      }
      if (s.payment_status === "no_payment_required" && s.mode !== "subscription") {
        return { kind: "ignore", reason: "no payment required" };
      }
      if (s.mode === "subscription") {
        const subscriptionId = idOf(s.subscription);
        if (!subscriptionId) return { kind: "ignore", reason: "subscription session without subscription id" };
        const joinAttemptId = asString(s.metadata?.joinAttemptId);
        // With delayed payment the paid invoice will settle this attempt.
        if (joinAttemptId && s.payment_status === "unpaid") return { kind: "ignore", reason: "join attempt awaits payment" };
        return {
          kind: "activate_membership",
          ...(joinAttemptId ? { joinAttemptId } : {}),
          ...(s.payment_status === "unpaid" ? {} : joinMarketingOf(s.metadata)),
          subscriptionId,
          ...(idOf(s.invoice) ? { invoiceId: idOf(s.invoice) } : {}),
          customerId: idOf(s.customer),
          memberId: asString(s.metadata?.memberId),
          tierId: asString(s.metadata?.tierId),
          // Only a session the join flow marked as a rejoin carries these, and
          // only `checkout.session.completed` can — an invoice on an old
          // subscription has no session and so can never claim to be one.
          rejoinMemberId: asString(s.metadata?.rejoinMemberId),
          rejoinMarketingOptIn: asString(s.metadata?.rejoinMarketingOptIn) === "1",
          // Seconds since the epoch on every Checkout Session (Stripe's
          // `Checkout.Session.created`, non-optional in the SDK's own types).
          occurredAt: secondsToDate(s.created),
          amountTotalPennies: typeof s.amount_total === "number" ? s.amount_total : null,
          currency: asString(s.currency),
          owedPennies: owedPenniesOf(s.metadata),
          owedCurrency: asString(s.metadata?.owedCurrency),
        };
      }
      const contributionId = asString(s.metadata?.contributionId);
      if (!contributionId) return { kind: "ignore", reason: "payment session without contributionId" };
      // Comma-separated because Stripe metadata values are strings.
      const also = (asString(s.metadata?.alsoContributionIds) ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      return {
        kind: "settle_contribution",
        contributionId,
        ...(also.length > 0 ? { alsoContributionIds: also } : {}),
        paymentIntentId: idOf(s.payment_intent),
        invoiceId: idOf(s.invoice),
        customerEmail: asString(s.customer_details?.email),
        customerName: asString(s.customer_details?.name),
        amountTotalPennies: typeof s.amount_total === "number" ? s.amount_total : null,
        currency: asString(s.currency),
      };
    }
    // 🛑 HOW AN ABANDONED EVENT CHECKOUT GIVES ITS PLACES BACK (the daily sweep
    // in services/event-seat-hold.ts is only the backstop). Stripe sends this
    // when a Session's `expires_at` passes unpaid; an event ticket's Session is
    // opened with a 30-minute hold (lib/event-seat-hold.ts), and Stripe's
    // inventory guide names this event as the signal to return reserved items
    // (docs.stripe.com/payments/checkout/managing-limited-inventory).
    //
    // An expired Session can never complete, so this cannot race a
    // `checkout.session.completed` for the same Session.
    //
    // EVENT BOOKINGS ONLY. An expired join, journal purchase, donation or UKCP fee
    // holds nothing anybody else is waiting for and is left as it was. The ticket
    // is always a booking Session's FIRST line, so `contributionType` names it.
    // A free or comped place with a gift opens a Session for the gift alone,
    // which names its event (`createContributionCheckout`): the gift is released
    // and the place, which cost nothing, stays (services/event-seat-hold.ts).
    case "checkout.session.expired": {
      const s = event.data.object as Stripe.Checkout.Session;
      // Belt and braces for "never touch a Session that completed": Stripe does
      // not send this event for one, and a payload claiming both is not acted on.
      if (s.status === "complete") return { kind: "ignore", reason: "expired event for a completed session" };
      if (s.mode !== "payment") return { kind: "ignore", reason: `expired ${s.mode} session holds no event place` };
      const type = asString(s.metadata?.contributionType);
      const bookingGift = type === "donation" && asString(s.metadata?.eventId) != null;
      if (type !== "event_ticket" && !bookingGift) return { kind: "ignore", reason: "expired session holds no event booking" };
      const contributionId = asString(s.metadata?.contributionId);
      if (!contributionId) return { kind: "ignore", reason: "expired session without contributionId" };
      const also = (asString(s.metadata?.alsoContributionIds) ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      return { kind: "release_expired_booking", contributionIds: [contributionId, ...also], sessionId: asString(s.id) };
    }
    case "invoice.payment_succeeded": {
      const inv = event.data.object as Stripe.Invoice;
      const subscriptionId = invoiceSubscriptionId(inv);
      if (!subscriptionId) return { kind: "ignore", reason: "invoice without subscription" };
      // 🛑 THE LATEST PERIOD END ACROSS THE LINES, not the first line's. A
      // proration or a pending one-off item can come first, carrying the OLD
      // period's end, and the applier's `greatest` would then keep the old
      // renewal date on a membership just paid for.
      const ends = (inv.lines?.data ?? []).map((l) => secondsToDate(l?.period?.end)).filter((d): d is Date => d != null);
      const periodEnd = ends.length ? new Date(Math.max(...ends.map((d) => d.getTime()))) : null;
      const meta = invoiceSubscriptionMetadata(inv);
      const joinAttemptId = asString(meta.joinAttemptId);
      // billing_reason distinguishes the first invoice ("subscription_create",
      // which the activate_membership welcome covers) from a true renewal
      // ("subscription_cycle") — only the latter gets a renewal receipt.
      return {
        kind: "renew_membership",
        subscriptionId,
        currentPeriodEnd: periodEnd,
        invoiceId: asString(inv.id),
        billingReason: asString((inv as unknown as { billing_reason?: unknown }).billing_reason),
        ...((inv as unknown as { billing_reason?: unknown }).billing_reason === "subscription_create" ? joinMarketingOf(meta) : {}),
        amountPaidPennies: typeof inv.amount_paid === "number" ? inv.amount_paid : null,
        currency: asString(inv.currency),
        subscriptionOwedPennies: owedPenniesOf(meta),
        subscriptionOwedCurrency: asString(meta.owedCurrency),
        customerId: idOf(inv.customer),
        ...(joinAttemptId ? { joinAttemptId } : {}),
        subscriptionMemberId: asString(meta.memberId),
        subscriptionTierId: asString(meta.tierId),
        occurredAt: secondsToDate((inv as unknown as { created?: unknown }).created),
        paidAt: secondsToDate((inv as unknown as { status_transitions?: { paid_at?: unknown } | null }).status_transitions?.paid_at),
      };
    }
    case "invoice.payment_failed": {
      const inv = event.data.object as Stripe.Invoice;
      const subscriptionId = invoiceSubscriptionId(inv);
      if (!subscriptionId) return { kind: "ignore", reason: "failed invoice without subscription" };
      return { kind: "payment_failed", subscriptionId, invoiceId: asString(inv.id) };
    }
    // 🛑 THE TWO WAYS A STALLED INVOICE ENDS WITHOUT BEING PAID; neither is a
    // subscription event (see `invoice_no_longer_open`). Both exist to clear the
    // confirm-your-renewal ask.
    case "invoice.voided":
    case "invoice.marked_uncollectible": {
      const inv = event.data.object as Stripe.Invoice;
      const subscriptionId = invoiceSubscriptionId(inv);
      if (!subscriptionId) return { kind: "ignore", reason: `${event.type} on an invoice without a subscription` };
      return { kind: "invoice_no_longer_open", subscriptionId, invoiceId: asString(inv.id), reason: event.type === "invoice.voided" ? "voided" : "uncollectible" };
    }
    // 🛑 THE OFF-SESSION 3D SECURE CASE, AND IT IS NOT `payment_failed`.
    // Stripe: *"Sent when the invoice requires customer authentication"*
    // (docs.stripe.com/billing/subscriptions/webhooks). See src/lib/stripe-events.ts.
    case "invoice.payment_action_required": {
      const inv = event.data.object as Stripe.Invoice;
      const subscriptionId = invoiceSubscriptionId(inv);
      // Only a SUBSCRIPTION invoice is a membership renewal. A one-off invoice
      // needing authentication is not a state Harbour can produce — every other
      // payment goes through hosted Checkout, which authenticates on the spot.
      if (!subscriptionId) return { kind: "ignore", reason: "action-required invoice without subscription" };
      return {
        kind: "payment_action_required",
        subscriptionId,
        invoiceId: asString(inv.id),
        // `hosted_invoice_url` (stripe@22.2.0): "The URL for the hosted invoice
        // page, which allows customers to view and pay an invoice. If the invoice
        // has not been finalized yet, this will be null." Through
        // `hostedInvoicePage`: a signature does not make a URL safe to send.
        hostedInvoiceUrl: hostedInvoicePage((inv as unknown as { hosted_invoice_url?: unknown }).hosted_invoice_url),
      };
    }
    case "customer.subscription.deleted": {
      const sub = event.data.object as Stripe.Subscription;
      return {
        kind: "cancel_membership",
        subscriptionId: sub.id,
        cancelAt: secondsToDate((sub as unknown as { canceled_at?: unknown }).canceled_at) ?? subscriptionPeriodEnd(sub),
        ended: true,
        ...(sub.cancellation_details?.reason === "payment_failed" ? { retriesExhausted: true } : {}),
        occurredAt: secondsToDate(event.created),
      };
    }
    case "customer.subscription.updated": {
      const sub = event.data.object as Stripe.Subscription;
      // 🛑 The period end is on the ITEM at the pinned API version
      // (`subscriptionPeriodEnd`); the Subscription carries none. Without it a
      // cancel made in the Stripe Dashboard leaves `cancel_at` unset and the
      // record saying "auto-renewing".
      const status = asString((sub as unknown as { status?: unknown }).status);
      if (sub.cancel_at_period_end) {
        // 🛑 A FAILING RENEWAL HAS ALREADY MOVED STRIPE'S PERIOD ON. Stripe
        // advances the period when it bills, paid or not, so auto-renewal
        // turned off while the renewal is `past_due` carries the end of a
        // year nobody has paid for. `unpaid` has the applier cap it.
        const unpaid = status === "past_due" || status === "unpaid" || status === "incomplete";
        return { kind: "cancel_membership", subscriptionId: sub.id, cancelAt: subscriptionPeriodEnd(sub), unpaid, occurredAt: secondsToDate(event.created) };
      }
      // cancel_at_period_end flipped back off → member resumed auto-renewal.
      //
      // 🛑 THE STATUS AND THE LATEST INVOICE RIDE WITH IT, because this branch is
      // NOT only "the member resumed": it is the catch-all for every
      // `customer.subscription.updated` Stripe sends that is not a pending
      // cancel — a price change, a quantity, a dunning transition, a Dashboard
      // edit. The applier needs both to tell those apart from a resumption.
      return {
        kind: "resume_membership",
        subscriptionId: sub.id,
        status,
        latestInvoiceId: idOf((sub as unknown as { latest_invoice?: unknown }).latest_invoice),
        occurredAt: secondsToDate(event.created),
      };
    }
    case "charge.dispute.created":
    case "charge.dispute.closed": {
      const dispute = event.data.object as Stripe.Dispute;
      const paymentIntentId = idOf(dispute.payment_intent);
      if (!paymentIntentId || !dispute.id || !Number.isSafeInteger(dispute.amount) || dispute.amount <= 0 || dispute.currency !== "gbp") {
        return { kind: "ignore", reason: "dispute without a GBP payment and amount" };
      }
      const outcome = event.type === "charge.dispute.created" ? "open"
        : dispute.status === "lost" ? "lost"
        : dispute.status === "won" || dispute.status === "warning_closed" ? "won" : null;
      if (!outcome) return { kind: "ignore", reason: "unrecognised dispute outcome" };
      return { kind: "record_dispute", disputeId: dispute.id, paymentIntentId, amountPennies: dispute.amount, outcome };
    }
    // `charge.refunded` fires for full AND partial refunds, and carries the running
    // TOTAL refunded on the charge — which is what we want to store, since a second
    // partial must not overwrite the first. What happens to one refund afterwards
    // is `refund.failed` / `refund.updated`, below.
    case "charge.refunded": {
      const c = event.data.object as Stripe.Charge;
      const paymentIntentId = idOf((c as unknown as { payment_intent?: unknown }).payment_intent);
      if (!paymentIntentId) return { kind: "ignore", reason: "charge.refunded without a payment intent" };
      const refundedPennies = typeof c.amount_refunded === "number" ? c.amount_refunded : 0;
      if (refundedPennies <= 0) return { kind: "ignore", reason: "charge.refunded with nothing refunded" };
      const latest = (c as unknown as { refunds?: { data?: { id?: unknown }[] } }).refunds?.data?.[0];
      return { kind: "record_refund", paymentIntentId, refundedPennies, refundId: asString(latest?.id) };
    }
    // 🛑 A REFUND STRIPE ACCEPTED CAN STILL FAIL, weeks later, or sit
    // pending (https://docs.stripe.com/refunds#failed-refunds). Both carry the
    // Refund. A failure is `refund.failed`; a cancellation, and a pending one
    // going through, are `refund.updated`. The deprecated `charge.refund.updated`
    // says nothing more, so it is not listened for.
    case "refund.failed":
    case "refund.updated": {
      const r = event.data.object as Stripe.Refund;
      const paymentIntentId = idOf(r.payment_intent);
      if (!paymentIntentId || !r.id || !Number.isSafeInteger(r.amount) || r.amount <= 0 || r.currency !== "gbp") {
        return { kind: "ignore", reason: "refund without a GBP payment and amount" };
      }
      const outcome = event.type === "refund.failed" || r.status === "failed" || r.status === "canceled" ? "failed" : r.status === "succeeded" ? "succeeded" : null;
      if (!outcome) return { kind: "ignore", reason: "refund still pending" };
      return {
        kind: "record_refund_outcome",
        outcome,
        paymentIntentId,
        refundId: r.id,
        amountPennies: r.amount,
        contributionId: asString(r.metadata?.harbour_contribution),
        claimId: asString(r.metadata?.harbour_claim),
        reason: asString(r.failure_reason),
      };
    }
    // 🛑 THE TWO WAYS A CARD ON FILE CHANGES. `payment_method.attached` is the
    // Billing Portal replacing a card (*"Occurs when a customer adds a payment
    // method"*); `payment_method.automatically_updated` is the card networks
    // reissuing it (*"These events include the card's new expiration date and
    // last four digits"*, https://docs.stripe.com/payments/cards/overview). One
    // branch: the same fact and the same write.
    //
    // 🛑 A NON-CARD PAYMENT METHOD FALLS THROUGH TO `ignore`. The event fires for
    // every type Stripe supports, and a bank-debit mandate has no `card`; writing
    // its absence over a live card would blank the account page's payment line.
    case "payment_method.attached":
    case "payment_method.automatically_updated": {
      const pm = event.data.object as Stripe.PaymentMethod;
      const customerId = idOf(pm.customer);
      if (!customerId) return { kind: "ignore", reason: "payment method with no customer" };
      const card = pm.card;
      if (!card) return { kind: "ignore", reason: `payment method of type ${pm.type}, which is not a card` };
      return {
        kind: "record_card",
        customerId,
        paymentMethodId: asString(pm.id),
        // 🛑 EVERY FIELD THROUGH A VALIDATOR: see `cardBrand` above for why this
        // payload differs from every other card Harbour stores.
        brand: cardBrand(card.brand),
        last4: cardLast4(card.last4),
        // Non-optional `number`s on `PaymentMethod.Card` in stripe@22.2.0, but read
        // defensively: this object comes off the wire, not out of a typed call.
        expMonth: cardExpMonth(card.exp_month),
        expYear: cardExpYear(card.exp_year),
      };
    }

    default:
      return { kind: "ignore", reason: `unhandled event ${event.type}` };
  }
}
/**
 * When the period this subscription has been paid up to ENDS.
 *
 * 🛑 IT IS ON THE ITEM, NOT THE SUBSCRIPTION, and reading the wrong one gives
 * `undefined` rather than an error. `Subscription.current_period_end` does not
 * exist in the pinned SDK (stripe@22.2.0) — `SubscriptionItem.current_period_end`
 * does. Both are read, newest shape first, so an older payload still answers.
 */
export function subscriptionPeriodEnd(sub: Stripe.Subscription): Date | null {
  const item = sub.items?.data?.[0] as unknown as { current_period_end?: unknown } | undefined;
  return secondsToDate(item?.current_period_end) ?? secondsToDate((sub as unknown as { current_period_end?: unknown }).current_period_end);
}
