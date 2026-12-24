import Stripe from "stripe";
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { contributions, members, memberships } from "../db/schema/index.js";
import { nameOf } from "../lib/member-name.js";

import { recordAudit } from "./audit.js";
import { fileHeldMembershipPayment, type heldMembershipPayment } from "./stripe-held-payment-notice.js";
import { getStripe, isStripeConfigured } from "./stripe-client.js";
import { refundSecondPaymentLine } from "./stripe-refunds.js";
import { asString, idOf, secondsToDate, subscriptionPeriodEnd, type Settlement } from "./stripe-settlement-plan.js";

// ── Mandates ─────────────────────────────────────────────────────────────────
// Ending a member's Stripe subscriptions once the period they paid for is
// over, a replayed or superseded activation, and a second subscription paid
// for one membership. `applySettlement` (stripe-settlement.ts) and the
// archive and lapse paths call them.

/**
 * 🛑 NO STRIPE SUBSCRIPTION OUTLIVES THE PERIOD IT PAID FOR. This pair of
 * functions, and the archive path that shares them, are the whole of that rule.
 *
 * Without it a rejoining member's old uncancelled mandate would keep charging:
 * `refuseIfArchived` keys on the filing state, rejoin un-archives them, and
 * they would pay twice for one membership. So the mandate is ended upstream,
 * at each point a membership genuinely ends, not guarded at settlement time.
 *
 * 🛑 "OUTLIVES THE PERIOD IT PAID FOR", NOT "OUTLIVES ITS MEMBERSHIP". Turning
 * off auto-renewal writes `cancelled` IMMEDIATELY with `cancel_at` at the end
 * of the period already bought, while the subscription stays live until then;
 * cancelling on a status change would revoke months they paid for. So the
 * trigger is a membership ENDING, never a status merely changing.
 *
 * WHERE IT FIRES, all sharing this pair:
 *   ARCHIVE      `applyArchive`: it refuses to run while any membership is
 *                live, so anything live then is stale. Covers the unattended
 *                24-month job, which shares that write.
 *   ACTIVATION   below: any activation recording a NEW subscription id ends
 *                the one it replaces.
 *   LAPSE        `cancelMandateForLapsedMembership`, which spares a
 *                subscription Stripe is still retrying (`cancelOneMandate`).
 *   SECOND       `refundSecondSubscription`: a second subscription paying for
 *   PAYMENT      a membership already paid for. The FIRST is kept, never this
 *                rule's to end: an activation that is a second payment
 *                supersedes nothing (`secondSubscriptionOf`).
 */
export async function supersededMandateIds(memberId: string | null, keepSubscriptionId: string | null, tx: DbOrTx = db): Promise<string[]> {
  // Dormant Stripe: there is no mandate to cancel because there is no Stripe, so
  // an entry telling the office to "cancel it in the dashboard" would be a lie.
  if (!memberId || !isStripeConfigured()) return [];
  const rows = await tx
    .selectDistinct({ subscriptionId: memberships.stripeSubscriptionId })
    .from(memberships)
    .where(
      and(
        eq(memberships.memberId, memberId),
        isNotNull(memberships.stripeSubscriptionId),
        ...(keepSubscriptionId ? [ne(memberships.stripeSubscriptionId, keepSubscriptionId)] : []),
      ),
    );
  return rows.map((r) => r.subscriptionId).filter((id): id is string => Boolean(id));
}

/**
 * End each of them, and file what happened. Never throws.
 *
 * 🛑 CALLED AFTER THE WRITE IT ACCOMPANIES. The archive and the activation
 * stand even if Stripe is unreachable: a failed housekeeping call must not stop
 * a record being filed or a member being made one on the night they paid. The
 * uncancelled mandate gets an audit line NAMING the subscription, the one thing
 * here anybody has to act on.
 *
 * Cancelled IMMEDIATELY rather than at period end: every caller has already
 * established that the period this mandate paid for is over, or (a second
 * payment for one membership) that it was paid for twice and is being given
 * back (`refundSecondSubscription`). `cancel` itself takes no money and
 * refunds none.
 */
export async function cancelMandates(
  memberId: string,
  subscriptionIds: string[],
  context: "archive" | "activation" | "second_payment" | "merge" | { lapseGraceCutoff: Date },
): Promise<"done" | "paid_ahead"> {
  if (!subscriptionIds.length || !isStripeConfigured()) return "done";

  // The name on the entry, because `audit_log.subject_id` is `on delete set
  // null` (as in `refuseIfArchived`).
  const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, memberId)).limit(1);
  const subjectLabel = m ? nameOf(m) : null;
  const reason = typeof context === "string" ? context : "lapse";
  const graceCutoff = typeof context === "object" ? context.lapseGraceCutoff : undefined;

  for (const subscriptionId of subscriptionIds) {
    const outcome = await cancelOneMandate(subscriptionId, graceCutoff);
    if (outcome.kind === "paid_ahead") return "paid_ahead";
    // Already gone is the common case and not news: a mandate usually dies of
    // failed payments first, and a re-delivered webhook re-runs this function.
    // `still_recovering` is silent too: Stripe is mid-dunning and may yet succeed.
    if (outcome.kind === "already_gone" || outcome.kind === "still_recovering" || outcome.kind === "protected") continue;
    await recordAudit({
      // No actor even on the staff archive path: nobody decided to cancel this;
      // the rule did.
      actor: null,
      action: outcome.kind === "cancelled" ? "membership.old_mandate_cancelled" : "membership.old_mandate_not_cancelled",
      subjectId: memberId,
      subjectLabel,
      detail: outcome.kind === "cancelled" ? { subscriptionId, context: reason } : { subscriptionId, context: reason, error: outcome.detail },
    });
  }
  return "done";
}

/**
 * Archiving a record ends every mandate it still carries.
 *
 * Exported for `member-archive.ts`, which reaches it by dynamic import: this
 * module already dynamically imports THAT one (`reinstateMemberForRejoin`), so a
 * static edge back would close the cycle.
 */
export async function cancelMandatesForArchivedMember(memberId: string): Promise<void> {
  await cancelMandates(memberId, await supersededMandateIds(memberId, null), "archive");
}

/** What `endStripeForErasure` ended, and what Stripe refused. */
export type StripeErasure = {
  subscriptions: { id: string; status: string }[];
  customers: string[];
  /** Subscriptions cancelled here that hold money to check: a paid invoice
   *  Harbour had not recorded, or a paid period still running. Stripe tells us
   *  this before the webhooks necessarily reach Harbour. */
  paidMidErase: string[];
  /** Those paid invoices Harbour had not recorded. */
  unrecordedInvoices: string[];
  /** Invoices the ledger does hold, whose paid period is still running. */
  runningInvoices: string[];
  /** Ids Stripe said do not exist (`resource_missing`): nothing to end. That can
   *  mean the id is from the other Stripe mode (live against test), so the audit
   *  entry keeps each id for the office to check. */
  notFound: string[];
  /** Set when Stripe refused: which call, on what, and its message. `not_configured`:
   *  Harbour holds ids and Stripe is not connected. */
  failed?: { what: "subscription" | "customer" | "search" | "not_configured"; id: string; error: string };
};

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/**
 * Erasure ends Stripe's side of the people it erases: every subscription they
 * ever held, whatever its status, then every Stripe customer of theirs.
 *
 * 🛑 NO `sparePayingRetries`. Lapse spares a `past_due` or `unpaid`
 * subscription because the member may still be there when Stripe's retry
 * succeeds; an erased person has no member to renew, so a retry that succeeded
 * later would bill them every year with nobody behind the payment.
 *
 * WHAT IS FOUND. The ids held here (`subscriptionIds` from the membership rows,
 * `customerIds` from the member rows) are only the last of each: a signed-out
 * or rejoin Checkout makes a new customer and overwrites the stored id, and a
 * replaced subscription whose cancel failed is named only in the audit log. So
 * Stripe is also searched by the `memberId` metadata Harbour writes on its
 * subscriptions and card-setup customers, for each record erased, and what that
 * finds is ended too.
 *
 * THE CUSTOMER is deleted: its name, email, saved card and billing address have
 * no retention duty on our side. Deleting a customer cancels its subscriptions
 * as well, but only those, so the list above is still ended one by one. Stripe
 * keeps the charges and invoices already made, and those carry the payer's name,
 * email and billing address; that is the payment record the Society's retention
 * rules want, and the payment rows here keep their Stripe ids.
 *
 * Stops at the first refusal and says what it was, so the caller can record it
 * and stop BEFORE the record goes: once it is gone nothing in Harbour can find
 * the customer again. Trying again is safe; a subscription or customer already
 * gone counts as done.
 */
export async function endStripeForErasure(args: {
  memberIds: string[];
  subscriptionIds: string[];
  customerIds: string[];
  knownInvoices: ReadonlySet<string>;
  /** Invoices an earlier attempt saw paying for a running period, not yet told. */
  savedRunning: ReadonlySet<string>;
  /** Keeps such an invoice's id; called before its subscription is cancelled. */
  saveRunning: (invoiceId: string) => Promise<void>;
}): Promise<StripeErasure> {
  const out: StripeErasure = { subscriptions: [], customers: [], notFound: [], paidMidErase: [], unrecordedInvoices: [], runningInvoices: [] };
  if (!isStripeConfigured()) {
    // Ids held with no Stripe to end them: erasing would lose the only way to
    // find them again, so say so rather than succeed.
    const held = args.subscriptionIds[0] ?? args.customerIds[0];
    return held ? { ...out, failed: { what: "not_configured", id: held, error: "Stripe is not configured" } } : out;
  }
  const stripe = getStripe();
  const subs = new Set(args.subscriptionIds);
  const customers = new Set(args.customerIds);
  for (const memberId of args.memberIds) {
    try {
      const query = `metadata['memberId']:'${memberId}'`;
      for await (const sub of stripe.subscriptions.search({ query, limit: 100 })) {
        subs.add(sub.id);
        const c = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
        if (c) customers.add(c);
      }
      for await (const c of stripe.customers.search({ query, limit: 100 })) customers.add(c.id);
    } catch (err) {
      return { ...out, failed: { what: "search", id: memberId, error: errText(err) } };
    }
  }
  // Puts one paid invoice in the list that is true of it now, asking the
  // ledger again: the list this scan started from may be an old attempt's.
  const name = async (subscriptionId: string, invoiceId: string, periodRunning: boolean): Promise<void> => {
    if (out.unrecordedInvoices.includes(invoiceId) || out.runningInvoices.includes(invoiceId)) return;
    const [held] = await db.select({ id: contributions.id }).from(contributions).where(eq(contributions.stripeInvoiceId, invoiceId)).limit(1);
    if (held && !periodRunning) return;
    (held ? out.runningInvoices : out.unrecordedInvoices).push(invoiceId);
    if (!out.paidMidErase.includes(subscriptionId)) out.paidMidErase.push(subscriptionId);
  };
  for (const id of subs) {
    // The status is read first to record it, and to see whether a retry has
    // just taken payment: the caller has already found no live membership, so a
    // paid invoice covering a period still running is money with no member.
    let status = "unknown";
    // Its latest invoice, when that paid for a period still running.
    let running: string | null = null;
    try {
      const sub = await stripe.subscriptions.retrieve(id, { expand: ["latest_invoice"] });
      status = sub.status;
      // Only one that was live before our cancel: a `canceled` subscription can
      // keep a paid invoice for a future period (a refunded staff cancel), and
      // nothing was taken by this erase.
      const latest = sub.latest_invoice;
      if (sub.status !== "canceled" && sub.status !== "incomplete_expired" && typeof latest === "object" && latest && latest.amount_paid > 0 &&
        paymentCoversGraceCutoff(sub, new Date())) running = latest.id ?? id;
    } catch (err) {
      if (err instanceof Stripe.errors.StripeError && err.code === "resource_missing") {
        out.notFound.push(id);
        continue;
      }
      // 🛑 FAIL CLOSED: a read that failed cannot say whether a retry took
      // payment, so this subscription is not cancelled and the erase is
      // refused; trying again is safe.
      else return { ...out, failed: { what: "subscription", id, error: errText(err) } };
    }
    // Saved first: Stripe can cancel and the reply still be lost, and the retry
    // then finds a cancelled subscription.
    if (running) await args.saveRunning(running);
    const outcome = await cancelOneMandate(id);
    if (outcome.kind === "failed") return { ...out, failed: { what: "subscription", id, error: outcome.detail } };
    if (outcome.kind === "cancelled") out.subscriptions.push({ id, status });
    // Named only once the cancel has worked, and before anything else can fail:
    // a retry skips a cancelled subscription.
    if (running) await name(id, running, true);
    // Read AFTER cancellation: a retry may succeed in the gap between the
    // subscription read and the cancel, and it may pay an older invoice while
    // the latest one is still open. 🛑 NO TIMES ARE COMPARED: Harbour's clock
    // and Stripe's need not agree, and a payment from before the erase may
    // still be waiting on its webhook. Every paid invoice Harbour did not
    // already hold counts.
    try {
      for await (const invoice of stripe.invoices.list({ subscription: id, status: "paid", limit: 100 })) {
        const invoiceId = invoice.id ?? id;
        if (invoice.amount_paid > 0 && (!args.knownInvoices.has(invoiceId) || args.savedRunning.has(invoiceId))) {
          await name(id, invoiceId, invoice.lines?.data.some((line) => line.period.end * 1000 > Date.now()) === true);
        }
      }
    } catch (err) {
      return { ...out, failed: { what: "subscription", id, error: errText(err) } };
    }
  }
  for (const id of customers) {
    try {
      await stripe.customers.del(id);
      out.customers.push(id);
    } catch (err) {
      if (err instanceof Stripe.errors.StripeError && err.code === "resource_missing") {
        out.notFound.push(id);
        continue;
      }
      return { ...out, failed: { what: "customer", id, error: errText(err) } };
    }
  }
  return out;
}

/**
 * A membership just lapsed: end its mandate, unless Stripe is still trying to
 * collect on it.
 *
 * Takes the subscription id the lapsed ROW carried rather than sweeping the
 * member's rows, because only that row's membership has ended — the same person
 * may hold another that has not. Called by the unattended lapse job, so it never
 * throws and needs no actor; this path checks for retries and new payments
 * immediately before ending the subscription.
 */
export async function cancelMandateForLapsedMembership(memberId: string, subscriptionId: string | null, graceCutoff: Date): Promise<"done" | "paid_ahead"> {
  return subscriptionId ? cancelMandates(memberId, [subscriptionId], { lapseGraceCutoff: graceCutoff }) : "done";
}

function paymentCoversGraceCutoff(sub: Stripe.Subscription, graceCutoff: Date): boolean {
  // Stripe can advance a billing period before collecting its invoice, even on
  // an active subscription. The paid invoice's lines show the period bought.
  const periodEnd = subscriptionPeriodEnd(sub);
  const invoice = sub.latest_invoice;
  return periodEnd != null && periodEnd > graceCutoff && typeof invoice === "object" && invoice?.status === "paid" &&
    invoice.lines?.data.some((line) => line.period.end * 1000 > graceCutoff.getTime()) === true;
}

/** A paid renewal may be visible in Stripe before Harbour receives its webhook. */
export async function hasStripePaymentAhead(subscriptionId: string | null, graceCutoff: Date): Promise<boolean> {
  if (!subscriptionId || !isStripeConfigured()) return false;
  try {
    const sub = await subscriptionOrNull(subscriptionId, ["latest_invoice"]);
    return sub != null && paymentCoversGraceCutoff(sub, graceCutoff);
  } catch {
    // The lapse still follows Harbour's dates if Stripe is unreachable. Any
    // failed cancellation lookup is reported through the mandate audit.
    return false;
  }
}

/**
 * 🛑 THE BACKSTOP, AND IT SHOULD NEVER FIRE. An entry from it IS the alarm.
 *
 * Everything above prevents a mandate outliving the period it paid for; this
 * catches subscriptions created before that prevention existed, whose
 * membership row has long since been superseded.
 *
 * The failure it prevents is a STUCK WEBHOOK. A member can hold several
 * membership rows (`memberships_one_active_per_member` forbids only two ACTIVE
 * ones), so a late invoice on a superseded row would flip it to `active` while
 * another already is, hit the partial unique index and throw; the route's 500
 * makes Stripe redeliver for three days, failing identically each time.
 *
 * So: ignore it, file it, and return normally. The 200 stops Stripe retrying
 * something that can never succeed. The money is untouched; only the
 * membership write is refused, and the entry names the subscription so
 * somebody can cancel the mandate.
 */
async function isSupersededMandate(memberId: string, subscriptionId: string): Promise<boolean> {
  const [live] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(and(eq(memberships.memberId, memberId), eq(memberships.status, "active"), sql`coalesce(${memberships.stripeSubscriptionId}, ${memberships.failedRenewalSubscriptionId}) is distinct from ${subscriptionId}`))
    .limit(1);
  return Boolean(live);
}

/** True when the settlement was refused and filed. Callers return `changed: 0`. */
export async function refuseIfSuperseded(memberId: string | null, subscriptionId: string, effect: string, payment: ReturnType<typeof heldMembershipPayment> = null): Promise<boolean> {
  if (!memberId) return false;
  if (!(await isSupersededMandate(memberId, subscriptionId))) return false;
  await fileSupersededMandate(memberId, subscriptionId, { effect }, payment);
  return true;
}

/** The `membership.superseded_mandate_payment` entry, written by both refusals. */
export async function fileSupersededMandate(memberId: string, subscriptionId: string, detail: { effect: string; reason?: string }, payment: ReturnType<typeof heldMembershipPayment> = null): Promise<void> {
  const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, memberId)).limit(1);
  await fileHeldMembershipPayment({
    action: "membership.superseded_mandate_payment",
    subjectId: memberId,
    subjectLabel: m ? nameOf(m) : null,
    detail: { subscriptionId, ...detail },
  }, payment);
}

/**
 * 🛑 A REPLAYED CHECKOUT SESSION MAY NOT UNDO THE ONE THAT CAME AFTER IT.
 *
 * `checkout.session.completed` is replayable (the dashboard's "Resend", Stripe's
 * retry window). `activate_membership` takes the member's NEWEST row, so an old
 * session for subscription A replayed after they moved to B would point that
 * row back at dead A, and `supersededMandateIds` would hand the live, paying B
 * to `cancelMandates`.
 *
 * 🛑 TIME-ORDERED, NOT STATE-ORDERED. "Refuse whenever the row holds a
 * different subscription" would break a lapsed member renewing by NEW
 * checkout, whose row holds their old id and must be superseded. Only WHEN the
 * person paid tells them apart: a renewal's session was created after the row
 * it replaces started; a replay's before.
 *
 * So the floor is the target row's own `startedAt`, and it applies only where
 * there is something to lose: the row must already carry a DIFFERENT
 * subscription id (a first join carries none; a redelivery carries the same
 * one). No `startedAt`, or no session timestamp, means no floor.
 */
export function isStaleActivation(row: { startedAt: Date | null; stripeSubscriptionId: string | null }, s: Extract<Settlement, { kind: "activate_membership" }>): boolean {
  if (!s.occurredAt || !row.startedAt) return false;
  if (!row.stripeSubscriptionId || row.stripeSubscriptionId === s.subscriptionId) return false;
  return s.occurredAt.getTime() < row.startedAt.getTime();
}

/**
 * What an activation records on the PERSON once their membership row is
 * written: the Stripe customer it bills (`customerId`, when the Session named
 * the member), and that no membership Checkout is open for them any more
 * (`closeEarlierMembershipCheckout`), so a Session already settled is never
 * settled again by a later press.
 *
 * 🛑 AFTER THE ROW, NEVER BEFORE: a second payment (`secondSubscriptionOf`)
 * or a replayed old Session must not point the member at the customer of a
 * subscription they are not billed on, and an archived record picks up none.
 */
export async function recordActivationOn(memberId: string | null, s: { memberId: string | null; customerId: string | null } | null): Promise<void> {
  if (!memberId) return;
  const customer = s?.memberId && s.customerId ? { stripeCustomerId: s.customerId } : {};
  await db
    .update(members)
    .set({ ...customer, membershipCheckoutSessionId: null, updatedAt: new Date() })
    .where(eq(members.id, memberId));
}

/** A subscription that pays a second time for a membership already paid for. */
type SecondSubscription = { subscriptionId: string; invoiceId: string | null; amountPaidPennies: number; paidAt: Date | null };

/**
 * 🛑 IS THIS SUBSCRIPTION A SECOND PAYMENT FOR A MEMBERSHIP ALREADY PAID FOR?
 *
 * Two Stripe pages open at once and both paid: two tabs pressed together, or
 * pages opened before Harbour remembered them. (A second press closes the
 * first, `closeEarlierMembershipCheckout`; this is the race that cannot.)
 * Whichever settled first holds the member's row; this is the other. Asked of
 * Stripe rather than the row, whose renewal date is written best-effort:
 *
 *  - the row is `active` on ANOTHER subscription, and Stripe says that one is
 *    collecting (`active` or `trialing`): the member is paid up; and
 *  - this subscription's latest invoice is its first (`subscription_create`)
 *    and the period it bought has not ended: it paid for the same time again.
 *
 * Never true of a membership Harbour sells: `startJoin` opens a Checkout only
 * for somebody with no live membership, or an overdue one, which holds no
 * subscription. A replayed Session for a subscription that ran its course
 * fails the second half and meets `isStaleActivation` as before.
 *
 * The same answer on every redelivery: Stripe keeps an ended subscription's
 * first invoice and period, so a second payment stays one after
 * `refundSecondSubscription` has ended it.
 *
 * 🛑 STRIPE UNREACHABLE THROWS: the webhook fails and Stripe delivers again,
 * rather than this deciding blind and ending the paid one.
 */
export async function secondSubscriptionOf(
  row: { status: string; stripeSubscriptionId: string | null },
  subscriptionId: string,
  now: Date = new Date(),
): Promise<SecondSubscription | null> {
  const kept = row.stripeSubscriptionId;
  if (row.status !== "active" || !kept || kept === subscriptionId || !isStripeConfigured()) return null;
  const sub = await subscriptionOrNull(subscriptionId, ["latest_invoice"]);
  const inv = sub?.latest_invoice;
  if (!sub || !inv || typeof inv !== "object") return null;
  const periodEnd = subscriptionPeriodEnd(sub);
  if (inv.billing_reason !== "subscription_create" || !periodEnd || periodEnd.getTime() <= now.getTime()) return null;
  const keptSub = await subscriptionOrNull(kept);
  if (keptSub?.status !== "active" && keptSub?.status !== "trialing") return null;
  return {
    subscriptionId,
    invoiceId: asString(inv.id),
    amountPaidPennies: typeof inv.amount_paid === "number" ? inv.amount_paid : 0,
    paidAt: secondsToDate(inv.status_transitions?.paid_at),
  };
}

/** A subscription as Stripe holds it, or null for one it has never heard of. */
async function subscriptionOrNull(id: string, expand?: string[]): Promise<Stripe.Subscription | null> {
  try {
    return await getStripe().subscriptions.retrieve(id, expand ? { expand } : undefined);
  } catch (err) {
    if (err instanceof Stripe.errors.StripeError && err.code === "resource_missing") return null;
    throw err;
  }
}

/**
 * Give a second membership payment back (`secondSubscriptionOf`).
 *
 * Its subscription is ended at once, so it never charges again. Its first
 * payment is a ledger line of its own, keyed by the invoice as every
 * membership payment is (`recordMembershipPayment`), so the invoice event, the
 * Session and a redelivery all find the one line; it is refunded through
 * `refundContribution` (claim, Stripe idempotency key, audit entry, "Refund
 * FAILED" in Sales if Stripe refuses) and the payer told, as for a UKCP fee
 * paid twice. Once only, however often it is asked.
 */
export async function refundSecondSubscription(memberId: string, keptSubscriptionId: string, second: SecondSubscription): Promise<void> {
  await cancelMandates(memberId, [second.subscriptionId], "second_payment");
  await recordActivationOn(memberId, null);
  const invoiceId = second.invoiceId;
  if (!invoiceId || second.amountPaidPennies <= 0) return;
  const onInvoice = and(eq(contributions.type, "subscription"), eq(contributions.stripeInvoiceId, invoiceId));
  const [had] = await db.select({ paymentIntentId: contributions.stripePaymentIntentId }).from(contributions).where(onInvoice).limit(1);
  const paymentIntentId = had?.paymentIntentId ?? (await invoicePaymentIntent(invoiceId));
  await db
    .insert(contributions)
    .values({
      memberId,
      type: "subscription",
      amountPennies: second.amountPaidPennies,
      status: "succeeded",
      source: "stripe",
      stripeInvoiceId: invoiceId,
      stripePaymentIntentId: paymentIntentId,
      metadata: { subscriptionId: second.subscriptionId },
      createdAt: second.paidAt ?? new Date(),
    })
    .onConflictDoNothing({ target: contributions.stripeInvoiceId, where: sql`type = 'subscription' and stripe_invoice_id is not null` });
  // The invoice event may have written the line first: the same payment.
  const [line] = await db
    .update(contributions)
    .set({
      memberId: sql`coalesce(${contributions.memberId}, ${memberId}::uuid)`,
      stripePaymentIntentId: sql`coalesce(${contributions.stripePaymentIntentId}, ${paymentIntentId}::text)`,
      metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || jsonb_build_object('secondPaymentOf', ${keptSubscriptionId}::text)`,
    })
    .where(onInvoice)
    .returning({ id: contributions.id, paymentIntentId: contributions.stripePaymentIntentId, refundedAt: contributions.refundedAt });
  if (!line || line.refundedAt) return;
  if (!line.paymentIntentId) {
    // Nothing to refund it through; Sales lists the line for the office.
    await db
      .update(contributions)
      .set({ refundNote: "Refund owed: paid twice for one membership, and Stripe's record of the payment could not be read. Refund it in Stripe." })
      .where(eq(contributions.id, line.id));
    return;
  }
  await refundSecondPaymentLine(line.id, memberId, "one membership");
}

type MandateCancelOutcome =
  | { kind: "cancelled" }
  | { kind: "protected" }
  /** Already cancelled (`status`, Stripe's), or no such subscription in this
   *  Stripe account (no `status`). */
  | { kind: "already_gone"; status?: Stripe.Subscription.Status }
  /** Stripe is still retrying it and may yet succeed. Left alone on purpose. */
  | { kind: "still_recovering" }
  | { kind: "paid_ahead" }
  | { kind: "failed"; detail: string };

/**
 * Cancel one subscription, immediately, and never throw.
 *
 * 🛑 It RETRIEVES before it cancels, so a webhook redelivery stays honest:
 * Stripe refuses to cancel an already-cancelled subscription, and a straight
 * `cancel()` would fail on the second delivery and file "this mandate is still
 * live" about one that is not. An alert that is sometimes wrong stops being
 * read.
 *
 * 🛑 A GRACE CUTOFF IDENTIFIES THE LAPSE PATH. A membership can lapse while
 * Stripe is still retrying its renewal (a failed payment does not move
 * `current_period_end`), and a retry that succeeds (Smart Retries, the card
 * Account Updater) re-activates it through `renew_membership`. Cancelling
 * `past_due` or `unpaid` would silently end the membership of somebody whose
 * card merely expired. So at lapse only `active` and `trialing` are ended, and
 * Stripe finishes its own retries; when they are exhausted Stripe itself
 * cancels (docs/stripe-go-live.md §4).
 */
export async function cancelOneMandate(subscriptionId: string, lapseGraceCutoff?: Date, mayCancel?: () => Promise<boolean>): Promise<MandateCancelOutcome> {
  try {
    const sub = await getStripe().subscriptions.retrieve(subscriptionId, lapseGraceCutoff ? { expand: ["latest_invoice"] } : undefined);
    if (lapseGraceCutoff && paymentCoversGraceCutoff(sub, lapseGraceCutoff)) return { kind: "paid_ahead" };
    // `incomplete_expired` is Stripe's own dead end for a first payment that
    // never succeeded: nothing to cancel, and cancelling it is refused.
    if (sub.status === "canceled" || sub.status === "incomplete_expired") return { kind: "already_gone", status: sub.status };
    // Anything that is not plainly live is left alone: `past_due` and `unpaid`
    // are mid-recovery, and `incomplete` / `incomplete_expired` / `paused` are
    // not collecting anyway, so ending them buys nothing and can only surprise.
    if (lapseGraceCutoff && sub.status !== "active" && sub.status !== "trialing") return { kind: "still_recovering" };
    if (mayCancel && !(await mayCancel())) return { kind: "protected" };
    await getStripe().subscriptions.cancel(subscriptionId);
    return { kind: "cancelled" };
  } catch (err) {
    // `resource_missing` means this id names nothing in the account we hold keys
    // for — a subscription deleted long ago, or data from before a key change.
    // There is nothing to cancel and nothing for anybody to do.
    if (err instanceof Stripe.errors.StripeError && err.code === "resource_missing") return { kind: "already_gone" };
    return { kind: "failed", detail: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300) };
  }
}

/** Whose membership row carries this subscription, if any. */
export async function subscriptionHolder(subscriptionId: string): Promise<string | null> {
  const [row] = await db
    .select({ memberId: memberships.memberId })
    .from(memberships)
    .where(eq(memberships.stripeSubscriptionId, subscriptionId))
    .limit(1);
  return row?.memberId ?? null;
}

/**
 * The payment intent that paid an invoice: what `charge.refunded` names, so a
 * refund issued in the Stripe Dashboard nets off the membership payment as it
 * does any other (`record_refund`).
 *
 * 🛑 THE INVOICE NO LONGER CARRIES IT. At the pinned API version the Invoice
 * has no `payment_intent`; it is on the invoice's payments, which an event
 * payload does not include, so it is asked for. Best-effort: a row without it
 * is still the right row, and only a Dashboard refund of it would go unrecorded.
 */
export async function invoicePaymentIntent(invoiceId: string): Promise<string | null> {
  if (!isStripeConfigured()) return null;
  try {
    const page = await getStripe().invoicePayments.list({ invoice: invoiceId, status: "paid", limit: 1 });
    return idOf(page.data[0]?.payment?.payment_intent);
  } catch {
    return null;
  }
}
