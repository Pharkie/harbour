import Stripe from "stripe";
import { and, eq, inArray, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { env } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";
import { contributions, members, membershipTiers } from "../db/schema/index.js";
import { tierIsBillable } from "../lib/membership-tiers.js";
import { seatHeldLine, seatHoldExpiresAt } from "../lib/event-seat-hold.js";

import { getStripe, isStripeConfigured } from "./stripe-client.js";
import { ONE_PAYMENT } from "./stripe-refunds.js";
import { asString, idOf, planSettlement } from "./stripe-settlement-plan.js";
import { applySettlement, RefundReadFailed } from "./stripe-settlement.js";
import { ORG_SHORT_NAME } from "../lib/org.js";

// The Stripe layer, the one door to Stripe: callers import from here, and the
// modules beside it (`stripe-*.ts`) hold its parts. Every payment is a
// `contributions` row. A one-off (event ticket, registration fee, article/issue
// purchase, donation) records its row first, `pending`, and Checkout settles
// it; a membership's row is written when Stripe says its invoice was paid
// (`recordMembershipPayment`), once per invoice:
//
//  - createContributionCheckout(): a one-off Checkout Session for pending contributions;
//  - createMembershipCheckout(): a subscription Checkout Session for a join;
//  - verifyWebhookEvent(): signature-checked event construction;
//  - getStripe(), isStripeConfigured(): the client (stripe-client.ts);
//  - refundContribution(): the one refund path (stripe-refunds.ts);
//  - planSettlement(): PURE, Stripe event to intended DB change (stripe-settlement-plan.ts);
//  - applySettlement(): the idempotent DB writer (stripe-settlement.ts), with the
//    mandate rules (stripe-mandates.ts) and its emails (stripe-settlement-emails.ts).
//
// Dormant without STRIPE_SECRET_KEY: the checkout helpers return
// { configured: false } and callers show their fallback.

export { getStripe, isStripeConfigured } from "./stripe-client.js";
export { refundContribution, type RefundOutcome } from "./stripe-refunds.js";
export { planSettlement, type Settlement } from "./stripe-settlement-plan.js";
export { cancelMandateForLapsedMembership, cancelMandatesForArchivedMember } from "./stripe-mandates.js";
export { applySettlement, RefundReadFailed } from "./stripe-settlement.js";

const WEBHOOK_SECRET = env("STRIPE_WEBHOOK_SECRET");

// ── Closing open Checkout Sessions ──────────────────────────────────────────

/**
 * Close the Stripe payment page a booking is still open on, when the booking has
 * been cancelled under it. Best-effort, never throws, like every call a
 * cancellation makes.
 *
 * 🛑 WITHOUT IT A CANCELLED PLACE COULD STILL BE PAID FOR: somebody on Stripe's
 * page when staff cancel could pay a minute later and be confirmed for a
 * cancelled booking with nothing refunded. The Session's id is on the ticket's
 * money (`rememberSeatHoldSession`, #758), and `checkout.session.expired` then
 * releases the unpaid booking as an expired hold is (services/event-seat-hold.ts).
 * Only a `pending` row is asked about: a paid one is the refund's business.
 */
export async function expireOpenCheckout(contributionId: string): Promise<boolean> {
  if (!UUID_RE.test(contributionId) || !isStripeConfigured()) return false;
  const [c] = await db.select({ status: contributions.status, metadata: contributions.metadata }).from(contributions).where(eq(contributions.id, contributionId)).limit(1);
  const sessionId = c?.status === "pending" ? c.metadata?.checkoutSessionId : null;
  if (typeof sessionId !== "string") return false;
  try {
    await getStripe().checkout.sessions.expire(sessionId);
    return true;
  } catch (err) {
    // Already expired, or paid in the last seconds (its settlement is on its
    // way). Either way the cancellation stands.
    console.warn(`[stripe] could not expire Checkout Session ${sessionId} for a cancelled booking —`, err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Before a second Checkout Session is opened for the same pending payment (a
 * UKCP fee, a signed-in journal purchase: `ONE_PAYMENT`), close the first, so
 * one thing is never payable on two Stripe pages at once.
 *
 *  - `clear`: nothing is open (no Session recorded, it expired, or this Stripe
 *    account has never heard of it), or it was open and is now expired.
 *  - `paid`: the earlier Session completed. It is settled now from Stripe's
 *    own record, as the success page would (`claimCheckoutSession`), and no
 *    second page opens.
 *  - `unknown`: Stripe could not be asked, or would not close it (paid in the
 *    last second, say). No second page opens; the member tries again.
 */
export async function closeEarlierCheckout(contributionId: string): Promise<"clear" | "paid" | "unknown"> {
  if (!UUID_RE.test(contributionId) || !isStripeConfigured()) return "clear";
  const [c] = await db.select({ status: contributions.status, metadata: contributions.metadata }).from(contributions).where(eq(contributions.id, contributionId)).limit(1);
  const sessionId = c?.status === "pending" ? c.metadata?.checkoutSessionId : null;
  return typeof sessionId === "string" ? closeCheckoutSession(sessionId) : "clear";
}

/**
 * The same for a membership: the subscription Session `startJoin` last gave
 * this person (`members.membership_checkout_session_id`), so one membership is
 * never payable on two Stripe pages at once. A paid one is settled as its
 * webhook would (`activate_membership`). The pointer is cleared when a
 * membership activates, so a Session already settled is never settled again.
 */
export async function closeEarlierMembershipCheckout(memberId: string): Promise<"clear" | "paid" | "unknown"> {
  if (!UUID_RE.test(memberId) || !isStripeConfigured()) return "clear";
  const [m] = await db.select({ sessionId: members.membershipCheckoutSessionId }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m?.sessionId) return "clear";
  const answer = await closeCheckoutSession(m.sessionId);
  // 🛑 A Session closed (or long gone) is forgotten, so a pointer left behind
  // never makes a later Stripe outage refuse someone with no page open. Only
  // that Session's id is cleared: a newer one opened meanwhile stays.
  if (answer === "clear") await db.update(members).set({ membershipCheckoutSessionId: null }).where(and(eq(members.id, memberId), eq(members.membershipCheckoutSessionId, m.sessionId)));
  return answer;
}

/** Remember the membership Session just opened for this person (see above).
 *  Best-effort, after Stripe has said yes, as `rememberSeatHoldSession` is: a
 *  Session not remembered is one a second press cannot close, and a second
 *  payment that lands is refunded (`secondSubscriptionOf`). */
export async function rememberMembershipCheckout(memberId: string, sessionId: string): Promise<void> {
  try {
    await db.update(members).set({ membershipCheckoutSessionId: sessionId }).where(eq(members.id, memberId));
  } catch (err) {
    console.error("[stripe] could not record the membership Checkout Session —", sessionId, err instanceof Error ? err.message : err);
  }
}

async function closeCheckoutSession(sessionId: string): Promise<"clear" | "paid" | "unknown"> {
  let session: Stripe.Checkout.Session;
  try {
    session = await getStripe().checkout.sessions.retrieve(sessionId);
  } catch (err) {
    // A Session this key has never seen (a test/live crossing) holds nothing
    // open. Any other refusal is not an answer about the Session.
    if (err instanceof Stripe.errors.StripeError && err.code === "resource_missing") return "clear";
    console.error(`[stripe] could not ask about Checkout Session ${sessionId} before opening another —`, err instanceof Error ? err.message : err);
    return "unknown";
  }
  if (session.status === "expired") return "clear";
  if (session.status === "complete") {
    if (session.mode !== "subscription") {
      // Refused (it did not match what was owed) is not paid: a second page may open.
      const claimed = await claimCheckoutSession(sessionId);
      return !claimed.ok && claimed.refused ? "unknown" : "paid";
    }
    // Settled as its webhook would settle it, from the same Session object.
    try {
      const applied = await applySettlement(planSettlement({ type: "checkout.session.completed", data: { object: session } } as unknown as Stripe.Event));
      return applied.refused ? "unknown" : "paid";
    } catch (err) {
      console.error(`[stripe] could not settle paid membership Checkout Session ${sessionId} —`, err instanceof Error ? err.message : err);
      return "unknown";
    }
  }
  try {
    await getStripe().checkout.sessions.expire(sessionId);
    return "clear";
  } catch (err) {
    console.error(`[stripe] could not close Checkout Session ${sessionId} before opening another —`, err instanceof Error ? err.message : err);
    return "unknown";
  }
}

// ── Checkout creation ────────────────────────────────────────────────────────

/**
 * 🛑 HARBOUR TAKES CARDS ONLY, AND EVERY CHECKOUT SESSION SAYS SO
 * (docs/stripe-go-live.md §4). A Session that names no methods takes whatever
 * the Dashboard has switched on, and a delayed method is not money: a Bacs or
 * SEPA debit completes Checkout on the payer's authorisation, days before the
 * debit is collected, and Stripe leaves the subscription active if that debit
 * then fails. Settlement activates a membership and settles a booking, a
 * purchase or a fee on `checkout.session.completed`, so it would give them
 * away.
 *
 * Apple Pay and Google Pay are cards to Stripe (they have no type of their
 * own), and hosted Checkout offers them under `card`. Link has its own type,
 * `link`, and its payment method carries no `card`, which is what the account
 * page's card line and the expiring-card notice read; it is not offered.
 */
export const CHECKOUT_PAYMENT_METHODS = ["card"] as const satisfies readonly Stripe.Checkout.SessionCreateParams.PaymentMethodType[];

export type CheckoutResult =
  | { ok: true; url: string }
  /** `not_billable` (membership only): the tier costs nothing, so there is no
   *  subscription to open. `stripe_error`: Stripe refused or was unreachable
   *  (`openCheckoutSession`). `missing_customer`: the Session named a customer
   *  this key does not hold (`createMembershipCheckout` opens it again by
   *  email, so no caller of that sees it). Every other reason is established
   *  before any call. */
  | { ok: false; reason: "not_configured" | "not_found" | "already_paid" | "no_session_url" | "not_billable" | "stripe_error" | "missing_customer" };

/**
 * The one place a Checkout Session is asked for, and the one place Stripe's own
 * failure becomes an answer instead of an exception: an outage, a rate limit or
 * a `price_…` id this key has never seen (a test/live crossing, see
 * docs/stripe-go-live.md) returns `stripe_error`, not a 500 after the caller has
 * written its rows.
 *
 * 🛑 STRIPE'S FAILURES ONLY; anything else is rethrown. A `TypeError` from
 * malformed params is a bug in this file, not Stripe having a bad night.
 *
 * Logged once, here, so an outage is findable in the container log. `type`,
 * `code` and `message` carry no key or card detail.
 *
 * `remembersOn`: the ledger lines that keep the Session's id; `onOpened`: any
 * other keeper (a membership's, `startJoin`).
 *
 * The payment methods are named here and nowhere else (`CHECKOUT_PAYMENT_METHODS`),
 * so no caller can open a Session that leaves them to the Dashboard.
 */
async function openCheckoutSession(
  params: Omit<Stripe.Checkout.SessionCreateParams, "payment_method_types" | "payment_method_configuration">,
  where: string,
  remembersOn: string[] = [],
  onOpened?: (sessionId: string) => Promise<void> | void,
): Promise<CheckoutResult> {
  let session: Stripe.Checkout.Session;
  try {
    session = await getStripe().checkout.sessions.create({ ...params, payment_method_types: [...CHECKOUT_PAYMENT_METHODS] });
  } catch (err) {
    if (!(err instanceof Stripe.errors.StripeError)) throw err;
    if (params.customer && err.code === "resource_missing" && err.param === "customer") {
      console.warn(`[stripe] ${where}: Stripe holds no customer ${params.customer} for this key`);
      return { ok: false, reason: "missing_customer" };
    }
    console.error(`[stripe] ${where}: Stripe refused the Checkout Session —`, err.type, err.code ?? "", err.message);
    return { ok: false, reason: "stripe_error" };
  }
  if (session.url && session.id && remembersOn.length > 0) await rememberSeatHoldSession(remembersOn, session.id);
  if (session.url && session.id && onOpened) await onOpened(session.id);
  return session.url ? { ok: true, url: session.url } : { ok: false, reason: "no_session_url" };
}

/**
 * Which paid event places a Checkout Session holds. Only an EVENT TICKET is
 * held (lib/event-seat-hold.ts). A £0 comped place is not in the Session (the
 * booking route sends only what is owed), so a free seat with a gift attached
 * opens a donation-only Session and holds nothing.
 */
function seatHoldFor(rows: { id: string; type: string }[], now: Date = new Date()): { expiresAt: Date; ticketIds: string[]; params: Pick<Stripe.Checkout.SessionCreateParams, "expires_at" | "custom_text"> } | null {
  const ticketIds = rows.filter((c) => c.type === "event_ticket").map((c) => c.id);
  if (ticketIds.length === 0) return null;
  const expiresAt = seatHoldExpiresAt(now);
  return {
    expiresAt,
    ticketIds,
    params: {
      expires_at: Math.floor(expiresAt.getTime() / 1000),
      // `submit` is the slot Stripe renders "alongside the payment confirmation
      // button" (stripe@22.2.0, Checkout.SessionCreateParams.CustomText), which
      // is where somebody deciding whether to pay now is looking.
      custom_text: { submit: { message: seatHeldLine(expiresAt) } },
    },
  };
}

/**
 * Write the Session's id onto the ticket money it holds places for, or onto the
 * gift that is all a free place's Session carries, so the daily sweep
 * (services/event-seat-hold.ts) can ask Stripe whether it was ever paid before
 * it releases anything; and onto a UKCP fee or a journal purchase, so a second
 * press can close the first page (`closeEarlierCheckout`). In `metadata`: a
 * pointer, not a fact any report asks about.
 *
 * 🛑 BEST-EFFORT, AFTER STRIPE HAS SAID YES. Throwing would 500 the booking with
 * a live Session nobody was given. Without the id the Session still expires and
 * `checkout.session.expired` still releases the booking; only the sweep's
 * backstop is slower (lib/event-seat-hold.ts, SEAT_HOLD_UNTRACKED_DAYS).
 */
async function rememberSeatHoldSession(contributionIds: string[], sessionId: string): Promise<void> {
  try {
    await db
      .update(contributions)
      .set({ metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || jsonb_build_object('checkoutSessionId', ${sessionId}::text)` })
      .where(inArray(contributions.id, contributionIds));
  } catch (err) {
    console.error("[stripe] could not record the Checkout Session holding event places —", sessionId, err instanceof Error ? err.message : err);
  }
}

const PRODUCT_NAME: Record<string, string> = {
  event_ticket: "Event ticket",
  registration_fee: "UKCP registration renewal fee",
  article_purchase: "Journal article",
  issue_purchase: "Journal issue",
  donation: `Donation to the ${ORG_SHORT_NAME}`,
  subscription: `${ORG_SHORT_NAME} membership`,
};

/**
 * A one-off Checkout Session that settles a single pending contribution. The
 * contribution id is carried in metadata + client_reference_id so the webhook
 * can match it back. Idempotent on the caller's side: an already-succeeded
 * contribution returns `already_paid`. `productName` names the line where the
 * type's own name says too little (a UKCP fee names its kind and period).
 */
export async function createContributionCheckout(
  contributionId: string,
  opts: { successUrl: string; cancelUrl: string; customerEmail?: string | null; productName?: string },
): Promise<CheckoutResult> {
  if (!isStripeConfigured()) return { ok: false, reason: "not_configured" };
  const [c] = await db.select().from(contributions).where(eq(contributions.id, contributionId)).limit(1);
  if (!c) return { ok: false, reason: "not_found" };
  if (c.status === "succeeded") return { ok: false, reason: "already_paid" };
  const hold = seatHoldFor([c]);
  // A gift on a free or comped place is the whole Session (the place cost
  // nothing), so the Session names the event, which is how
  // `checkout.session.expired` knows to release it, and remembers itself on the
  // gift for the sweep, as a ticket's does.
  const giftFor = c.metadata?.eventId;
  const bookingGiftOf = c.type === "donation" && typeof giftFor === "string" ? giftFor : null;
  // A UKCP fee or a journal purchase remembers its Session too, so a second
  // press can close it before opening another (`closeEarlierCheckout`): one
  // thing, one open page.
  const remembersOn = bookingGiftOf || ONE_PAYMENT[c.type] ? [contributionId] : hold?.ticketIds;

  return openCheckoutSession(
    {
      mode: "payment",
      client_reference_id: contributionId,
      metadata: { contributionId, contributionType: c.type, ...(bookingGiftOf ? { eventId: bookingGiftOf } : {}) },
      payment_intent_data: { metadata: { contributionId } },
      customer_email: opts.customerEmail ?? undefined,
      success_url: opts.successUrl,
      cancel_url: opts.cancelUrl,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: c.currency,
            unit_amount: c.amountPennies,
            product_data: { name: opts.productName ?? PRODUCT_NAME[c.type] ?? `${ORG_SHORT_NAME} payment` },
          },
        },
      ],
      ...hold?.params,
    },
    `contribution ${contributionId}`,
    remembersOn,
  );
}

/**
 * One Checkout Session covering SEVERAL contributions — an event ticket plus the
 * optional donation added to it. Two rows in the ledger (the donation keeps its
 * own type and fund, so it reaches the donations report and Gift Aid), one payment
 * for the person paying.
 *
 * Every id travels in metadata; the webhook settles them together.
 * UNTESTED AGAINST REAL STRIPE — the keys are not live yet (docs/prod-state.md).
 */
export async function createCombinedCheckout(
  contributionIds: string[],
  opts: { successUrl: string; cancelUrl: string; customerEmail?: string | null },
): Promise<CheckoutResult> {
  if (!isStripeConfigured()) return { ok: false, reason: "not_configured" };
  const [primaryId, ...extraIds] = contributionIds;
  if (!primaryId) return { ok: false, reason: "not_found" };
  const rows = await db.select().from(contributions).where(inArray(contributions.id, contributionIds));
  if (rows.length !== contributionIds.length) return { ok: false, reason: "not_found" };
  if (rows.some((c) => c.status === "succeeded")) return { ok: false, reason: "already_paid" };
  // Keep the caller's order: the primary must stay first for the webhook's
  // follow-on effects (guest-account linkage) to attach to the right row.
  const ordered = contributionIds.map((id) => rows.find((c) => c.id === id)!);
  // A ticket with a gift: the hold covers the whole Session, gift included, the
  // way `releaseUnpaidBooking` takes back the whole booking.
  const hold = seatHoldFor(ordered);

  return openCheckoutSession(
    {
      mode: "payment",
      client_reference_id: primaryId,
      metadata: {
        contributionId: primaryId,
        contributionType: ordered[0]!.type,
        ...(extraIds.length > 0 ? { alsoContributionIds: extraIds.join(",") } : {}),
      },
      payment_intent_data: { metadata: { contributionId: primaryId } },
      customer_email: opts.customerEmail ?? undefined,
      success_url: opts.successUrl,
      cancel_url: opts.cancelUrl,
      line_items: ordered.map((c) => ({
        quantity: 1,
        price_data: {
          currency: c.currency,
          unit_amount: c.amountPennies,
          product_data: { name: PRODUCT_NAME[c.type] ?? `${ORG_SHORT_NAME} payment` },
        },
      })),
      ...hold?.params,
    },
    `contributions ${contributionIds.join(", ")}`,
    hold?.ticketIds,
  );
}

/**
 * A subscription Checkout Session for a membership join/renewal. The Stripe
 * Price id comes from the tier; member + tier are carried in metadata so the
 * webhook can activate the right membership.
 *
 * 🛑 ONE STRIPE CUSTOMER PER MEMBER: given `stripeCustomerId`, the Session
 * bills that customer; without it Stripe makes a new one, which activation
 * then stamps on the member. The caller passes it only for the signed-in
 * holder of the record (`startJoin`), because Stripe prefills that customer's
 * saved card and billing address on the page.
 *
 * A customer this key does not hold (one minted under the other Stripe mode,
 * or deleted in the Dashboard) opens the page by email instead, so a stale id
 * never stops a member paying; the payment's own customer replaces it.
 */
export async function createMembershipCheckout(args: {
  joinAttemptId?: string;
  memberId: string;
  tierId: string;
  stripePriceId: string;
  customerEmail?: string | null;
  stripeCustomerId?: string | null;
  successUrl: string;
  cancelUrl: string;
  rejoin?: { marketingOptIn: boolean };
  /** The box of a signed-out join on any other record, recorded once paid. */
  joinMarketing?: boolean;
  /** When it was ticked: a tick beats a no given before it. */
  joinTickedAt?: Date;
  /** Handed the Session's id once Stripe has opened it, for the caller to
   *  remember (`startJoin`, so a second press can close it). */
  onOpened?: (sessionId: string) => Promise<void> | void;
}): Promise<CheckoutResult> {
  if (!isStripeConfigured()) return { ok: false, reason: "not_configured" };
  // 🛑 THE TIER IS RE-READ HERE, AND THE ANSWER IS ABOUT MONEY. A tier that
  // bills nothing (`tierIsBillable`: Life, or any tier the office has priced at
  // 0) takes no subscription, whatever `stripe_price_id` it once held. `startJoin`
  // refuses first; this is the guard at the till, because only the tier can say
  // what the amount should be.
  const [tier] = await db
    .select({ pricePennies: membershipTiers.pricePennies, billingInterval: membershipTiers.billingInterval, currency: membershipTiers.currency })
    .from(membershipTiers)
    .where(eq(membershipTiers.id, args.tierId))
    .limit(1);
  if (!tier) return { ok: false, reason: "not_found" };
  if (!tierIsBillable(tier)) return { ok: false, reason: "not_billable" };
  // 🛑 `rejoinMemberId` is the ONE marker that lets a payment un-archive
  // somebody. Only this server writes it, on a Session it creates because the
  // join flow recognised an archived address, and it returns over a
  // signature-verified webhook, so nobody outside can mint one. It names the
  // member so settlement can check that the marker and the money agree.
  //
  // The marketing tick rides with it because a rejoin writes NOTHING to the
  // record before the payment lands; settlement applies it as a fresh, dated
  // consent.
  const metadata = {
    memberId: args.memberId,
    tierId: args.tierId,
    // What this Session is opened to charge, minted here like the ids: settlement
    // compares the charge with it, so a tier price changed while somebody is
    // paying does not refuse them (`applyActivateMembership`).
    owedPennies: String(tier.pricePennies),
    owedCurrency: tier.currency,
    ...(args.joinAttemptId ? { joinAttemptId: args.joinAttemptId } : {}),
    ...(args.rejoin ? { rejoinMemberId: args.memberId, rejoinMarketingOptIn: args.rejoin.marketingOptIn ? "1" : "0" } : {}),
    ...(args.joinMarketing !== undefined ? { joinMarketingOptIn: args.joinMarketing ? "1" : "0" } : {}),
    ...(args.joinTickedAt ? { joinTickedAt: args.joinTickedAt.toISOString() } : {}),
  };
  const open = (customer: string | null) =>
    openCheckoutSession(
      {
        mode: "subscription",
        client_reference_id: args.memberId,
        metadata,
        subscription_data: { metadata },
        customer: customer ?? undefined,
        customer_email: customer ? undefined : (args.customerEmail ?? undefined),
        success_url: args.successUrl,
        cancel_url: args.cancelUrl,
        line_items: [{ price: args.stripePriceId, quantity: 1 }],
      },
      `membership for member ${args.memberId}`,
      [],
      args.onOpened,
    );
  const result = await open(args.stripeCustomerId ?? null);
  return !result.ok && result.reason === "missing_customer" ? open(null) : result;
}

/**
 * Stripe's hosted card capture for a member who has NO Stripe customer: a
 * `mode: "setup"` Checkout Session, which saves a card and charges nothing.
 * Members imported from WordPress have no customer, and the Billing Portal
 * cannot open without one (#480). Settlement then starts the subscription from
 * the member's EXISTING renewal date, so nothing is charged until the year they
 * already paid for runs out.
 *
 * 🛑 THE CUSTOMER IS CREATED HERE AND STORED AT SETTLEMENT, NOT NOW. Storing it
 * now would send an abandoned attempt down the PORTAL branch next time, which
 * captures a card and starts no subscription. The cost is an empty Customer in
 * Stripe per abandoned attempt: no card, no subscription, no money.
 */
export async function createCardSetupCheckout(args: {
  memberId: string;
  email: string;
  name?: string | null;
  /**
   * The TIER's currency, because the subscription this card will pay is
   * created from that tier's Price. 🛑 Stripe refuses a `setup` Session that
   * names neither a currency nor its payment methods (`parameter_missing`), and
   * the mocked SDK in the tests validates no parameters, so no test would see
   * one that lost both.
   */
  currency: string;
  successUrl: string;
  cancelUrl: string;
}): Promise<CheckoutResult> {
  if (!isStripeConfigured()) return { ok: false, reason: "not_configured" };
  const customer = await getStripe().customers.create({
    email: args.email,
    ...(args.name ? { name: args.name } : {}),
    // So a customer found in the Dashboard can be traced back to a record here.
    metadata: { memberId: args.memberId },
  });
  return openCheckoutSession(
    {
      mode: "setup",
      currency: args.currency.toLowerCase(),
      customer: customer.id,
      client_reference_id: args.memberId,
      // On the SESSION, because the webhook reads the session and nothing else.
      // `client_reference_id` carries the same id as a belt-and-braces second
      // copy, exactly as the subscription checkout does.
      metadata: { memberId: args.memberId },
      success_url: args.successUrl,
      cancel_url: args.cancelUrl,
    },
    `card setup for member ${args.memberId}`,
  );
}

/**
 * Settle a completed card-setup session from the success redirect, so the page
 * the member lands on can state what happened rather than guess at it.
 *
 * Idempotent with the webhook — whoever arrives first does the work, the other
 * finds the subscription already on the row and no-ops. That matters more here
 * than on the payment path: the confirmation names the card and the renewal
 * date, and a webhook that has not landed yet would leave the member reading a
 * page that says nothing about the card they just typed in.
 */
export async function claimCardSetupSession(sessionId: string, memberId: string): Promise<boolean> {
  if (!isStripeConfigured() || !sessionId.startsWith("cs_")) return false;
  let session: Stripe.Checkout.Session;
  try {
    session = await getStripe().checkout.sessions.retrieve(sessionId);
  } catch {
    return false;
  }
  if (session.mode !== "setup" || session.status !== "complete") return false;
  const plan = planSettlement({ type: "checkout.session.completed", data: { object: session } } as unknown as Stripe.Event);
  // 🛑 WHOSE SESSION IT IS, CHECKED BEFORE IT IS APPLIED. A success URL can be
  // shared or replayed, and the reader is not necessarily the payer — the same
  // discipline `claimCheckoutSession` applies to the purchase grant it gives. It is
  // the ORDER that matters: settling first and refusing afterwards would let
  // anybody holding the link start somebody else's subscription.
  if (plan.kind !== "start_autorenewal" || plan.memberId !== memberId) return false;
  await applySettlement(plan);
  return true;
}

/**
 * Verify a completed Checkout session from the success redirect and settle its
 * contribution immediately (idempotent with the webhook — whoever runs first
 * wins, the other no-ops). Returns the buyer's member id, whether this session
 * was already claimed once, and `grantable`: the journal purchase this first
 * claim may let the browser read (services/purchase-grant.ts), or null.
 *
 * 🛑 NOBODY IS SIGNED IN FROM HERE. The email is whatever the payer typed on
 * Stripe's page, so it proves nothing about who owns the address: signing in
 * an existing account would hand it to anybody who paid with its address
 * (#818), and signing in an account this payment made would hand the payer a
 * record whose address they never proved, which the real owner's later
 * payments then land on. The payer reads what they bought by the browser's
 * purchase grant; the account is reached by its password, or by a link sent to its
 * address. First claim only, so a shared or replayed success URL grants
 * nothing.
 */
export async function claimCheckoutSession(
  sessionId: string,
): Promise<{ ok: true; contributionId: string; memberId: string | null; alreadyClaimed: boolean; grantable: string | null } | { ok: false; refused?: true }> {
  if (!isStripeConfigured() || !sessionId.startsWith("cs_")) return { ok: false };
  let session: Stripe.Checkout.Session;
  try {
    session = await getStripe().checkout.sessions.retrieve(sessionId);
  } catch {
    return { ok: false };
  }
  if (session.mode !== "payment" || session.payment_status !== "paid") return { ok: false };
  // The same plan the webhook makes, so the id comes from metadata alone and the
  // amount check sees every row the Session paid for.
  const plan = planSettlement({ type: "checkout.session.completed", data: { object: session } } as unknown as Stripe.Event);
  if (plan.kind !== "settle_contribution") return { ok: false };
  const contributionId = plan.contributionId;
  // 🛑 A REFUSED PAYMENT IS NOT A PAID ONE: no claim, no grant, no "purchased".
  try {
    if ((await applySettlement(plan)).refused) return { ok: false, refused: true };
  } catch (err) {
    // The money is recorded and the buyer has paid; the webhook reconciles a refund.
    if (!(err instanceof RefundReadFailed)) throw err;
    console.error("[stripe] return page:", err.message);
  }

  const [c] = await db
    .select({ memberId: contributions.memberId, type: contributions.type, status: contributions.status })
    .from(contributions)
    .where(eq(contributions.id, contributionId))
    .limit(1);
  if (!c) return { ok: false };
  // 🛑 ONE FIRST CLAIM, decided by the database: two requests for the same
  // success URL at once (a double-click, a shared link opened alongside) must
  // not both be told they were first, or both browsers would get the grant.
  const firstClaim = await db
    .update(contributions)
    .set({ metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || jsonb_build_object('claimedAt', ${new Date().toISOString()}::text)` })
    .where(and(eq(contributions.id, contributionId), sql`${contributions.metadata}->>'claimedAt' is null`))
    .returning({ id: contributions.id });
  const alreadyClaimed = firstClaim.length === 0;
  const journalPurchase = c.type === "article_purchase" || c.type === "issue_purchase";
  const grantable = !alreadyClaimed && journalPurchase && c.status === "succeeded" ? contributionId : null;
  return { ok: true, contributionId, memberId: c.memberId, alreadyClaimed, grantable };
}

/**
 * Move a live subscription onto a different price, from its next renewal.
 *
 * Replaces the single subscription item rather than adding one: a membership is
 * one seat on one tier, and adding would bill both. `proration_behavior: "none"`
 * always: nothing is billed today, the renewal date is untouched, and the
 * member meets the new rate at their next renewal.
 */
/** Returns the Price the subscription was on before the move (null when dormant). */
export async function updateSubscriptionTier(subscriptionId: string, newPriceId: string): Promise<string | null> {
  if (!isStripeConfigured()) return null;
  const sub = await getStripe().subscriptions.retrieve(subscriptionId);
  const item = sub.items.data[0];
  if (!item) throw new Error(`Subscription ${subscriptionId} has no items to move.`);
  await getStripe().subscriptions.update(subscriptionId, {
    items: [{ id: item.id, price: newPriceId }],
    proration_behavior: "none",
  });
  return item.price?.id ?? null;
}

/**
 * The Stripe Price a live subscription is actually being billed on.
 *
 * Asked of STRIPE rather than inferred from Harbour. Prices are immutable, so a
 * tier's `stripe_price_id` says what a NEW subscription would be created with, and every existing
 * subscription goes on billing the Price it was created with until it is moved.
 * The two are the same number until somebody edits a price, and after that the
 * only place the truth lives is Stripe.
 *
 * Null when dormant, when the subscription is gone, or when Stripe answers
 * something without an item — never a throw, because the caller is counting a
 * population and one unreadable subscription must not take the other three
 * hundred with it.
 */
export async function subscriptionPriceId(subscriptionId: string): Promise<string | null> {
  if (!isStripeConfigured()) return null;
  try {
    const sub = await getStripe().subscriptions.retrieve(subscriptionId);
    return sub.items.data[0]?.price?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * A Stripe Billing Portal session so a member can update their card (and manage
 * the subscription) on Stripe's hosted, PCI-compliant page. Returns the URL to
 * redirect to. Dormant until keys are present.
 */
export async function createBillingPortalSession(stripeCustomerId: string, returnUrl: string): Promise<CheckoutResult> {
  if (!isStripeConfigured()) return { ok: false, reason: "not_configured" };
  const session = await getStripe().billingPortal.sessions.create({ customer: stripeCustomerId, return_url: returnUrl });
  return session.url ? { ok: true, url: session.url } : { ok: false, reason: "no_session_url" };
}

/**
 * Turn the member's Stripe subscription auto-renewal off (cancel at period end)
 * or back on. Returns whether Stripe was actually told: false while dormant, or
 * when Stripe refused, and the caller then writes nothing. Never throws.
 */
export async function setSubscriptionAutoRenew(subscriptionId: string, autoRenew: boolean): Promise<boolean> {
  if (!isStripeConfigured()) return false;
  try {
    await getStripe().subscriptions.update(subscriptionId, { cancel_at_period_end: !autoRenew });
    return true;
  } catch {
    return false;
  }
}

// ── Webhook verification ─────────────────────────────────────────────────────

/**
 * Construct + signature-verify a webhook event. Throws on a bad signature.
 *
 * 🛑 ASYNC, AND IT HAS TO BE. The synchronous `constructEvent` needs Node's
 * synchronous crypto; under Bun the SDK falls back to WebCrypto and throws
 * "SubtleCryptoProvider cannot be used in a synchronous context" for every
 * event, so every real delivery would be refused with a 400. Tests don't see
 * it: those that verify a signature run under vitest/Node and the rest mock
 * the SDK. `constructEventAsync` works in both runtimes.
 */
export async function verifyWebhookEvent(payload: string, signature: string): Promise<Stripe.Event> {
  if (!WEBHOOK_SECRET) throw new Error("Stripe webhook is not configured (STRIPE_WEBHOOK_SECRET missing)");
  return await getStripe().webhooks.constructEventAsync(payload, signature, WEBHOOK_SECRET);
}
