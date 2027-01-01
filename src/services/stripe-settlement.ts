import type Stripe from "stripe";
import { and, desc, eq, inArray, isNotNull, isNull, lt, ne, notExists, or, sql, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { baseUrl } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";
import { accreditationSubmissions, authCredentials, pendingJoinNames, auditLog, contributions, paymentDisputes, giftAidDeclarations, members, membershipPeriods, memberships, membershipTiers } from "../db/schema/index.js";
import { nameOf } from "../lib/member-name.js";

import { recordAudit } from "./audit.js";
import { currentMembershipFirst } from "./membership-check.js";
import { NO_PENDING_MOVE, renewalTierId } from "./pending-tier-columns.js";
import { getStripe, isStripeConfigured } from "./stripe-client.js";
import { ONE_PAYMENT, UNCONFIRMED_REFUND_NOTE, liveRefundedPennies, onePaymentOf, recordRefundAudit, releaseFailedRefund, settleRefund, refundSecondPayment, refundSecondPaymentLine, repeatPurchaseOf, secondFeePaymentOf } from "./stripe-refunds.js";
import { asString, idOf, subscriptionPeriodEnd, type Settlement } from "./stripe-settlement-plan.js";
import { cancelMandates, fileSupersededMandate, invoicePaymentIntent, isStaleActivation, recordActivationOn, refundSecondSubscription, refuseIfSuperseded, secondSubscriptionOf, subscriptionHolder, supersededMandateIds } from "./stripe-mandates.js";
import { fileHeldMembershipPayment, heldMembershipPayment } from "./stripe-held-payment-notice.js";
import { contributionsOwed, fileAmountMismatch, matchesWhatWasOwed, tierOwed } from "./stripe-settlement-amount.js";
import { sendCardUpdateReminder, sendMembershipRenewalReceipt, sendMembershipWelcome, sendRenewalConfirmationAsk } from "./stripe-settlement-emails.js";

// ── Settlement: the applier ──────────────────────────────────────────────────
// `applySettlement` writes what `planSettlement` (stripe-settlement-plan.ts)
// decided, one function per settlement kind. Idempotent: a re-delivered event
// is safe.


/**
 * Has the Society recorded a membership run for this person before now?
 *
 * The register (`membership_periods`) is written by the nightly reconciler and
 * by the WordPress import, and by no settlement — so it answers a question about
 * the world BEFORE the payment being settled, which is exactly what "is this a
 * renewal or somebody's first membership" needs and what the row's own columns
 * can no longer tell apart once `activate_membership` has run.
 */
async function hasEarlierMembershipRun(memberId: string): Promise<boolean> {
  const [p] = await db.select({ id: membershipPeriods.id }).from(membershipPeriods).where(eq(membershipPeriods.memberId, memberId)).limit(1);
  return Boolean(p);
}

/**
 * The member's name for an audit entry's `subjectLabel`.
 *
 * `audit_log.subject_id` is `on delete set null`, so an entry written without a
 * label reads as an act performed on nobody once that person is erased.
 */
async function memberLabel(memberId: string): Promise<string | null> {
  const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m) return null;
  return nameOf(m) || m.email;
}

/**
 * 🛑 A WEBHOOK MAY NOT MAKE AN ARCHIVED PERSON A MEMBER AGAIN.
 *
 * Archiving is a human filing decision (out of the directory, out of every
 * mailing, sign-in disabled), and `archiveMember` refuses while any live
 * membership exists, so `archived` and `active` should never be true of the
 * same person. Three settlements write `status: "active"` keyed on a Stripe
 * subscription id alone, so a late `invoice.paid` on an archived person's
 * uncancelled subscription would make them a member again, journal paywall,
 * members-only archive and recordings included.
 *
 * NOTHING IS SWALLOWED: Stripe holds the payment, and every `contributions` row
 * is still written. Only the MEMBERSHIP GRANT is refused, with an audit entry
 * naming the person so the office can act. Refused rather than un-archived
 * because reinstating carries a consent rule (member-archive.ts), and an
 * archived person cannot sign in, so this is a stale mandate, not a rejoin.
 */
async function refuseIfArchived(memberId: string | null, effect: string, subscriptionId?: string, payment: ReturnType<typeof heldMembershipPayment> = null): Promise<boolean> {
  if (!memberId) return false;
  if (!UUID_RE.test(memberId)) {
    await fileMissingMemberPayment(effect, payment, "member identifier invalid");
    return true;
  }
  const [m] = await db
    .select({ filingState: members.filingState, deletedAt: members.deletedAt, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  // Late deliveries can still name an erased record. File only the payment,
  // as no member record remains and a retry cannot bring it back.
  if (!m) {
    await fileMissingMemberPayment(effect, payment, "member record missing");
    return true;
  }
  // A merged-away record is no member either: a payment landing on it (a
  // Checkout it left open) is filed for the office to refund, not recorded.
  if (m.filingState !== "archived" && !m.deletedAt) return false;
  // A replay can name the original member after their paid subscription
  // moved to the survivor. Only that exact match rules out a refund alert.
  if (subscriptionId && m.deletedAt) {
    const owner = await subscriptionHolder(subscriptionId);
    if (owner && owner === (await liveMemberOrMergedInto(eq(members.id, memberId), true))) return true;
  }
  // No actor: a webhook did this, as with `membership.lapsed` from the nightly
  // sweep. `subjectLabel` as well as `subjectId`, because `audit_log.subject_id`
  // is `on delete set null`: without the name, erasing this person later would
  // leave an entry about nobody.
  await fileHeldMembershipPayment({
    action: "membership.archived_payment",
    subjectId: memberId,
    subjectLabel: nameOf(m),
    detail: { effect, ...(m.deletedAt ? { reason: "member record merged", subscriptionId } : {}) },
  }, payment);
  // A payment on a merged-away record bought a subscription no row will ever
  // carry: it is ended here, or it would rebill every year.
  // Unless a row now carries it: a redelivered Session for a record merged
  // since its payment settled finds the subscription on the survivor's row,
  // and that one is the member's live mandate.
  if (subscriptionId && m.deletedAt && !(await subscriptionHolder(subscriptionId))) await cancelMandates(memberId, [subscriptionId], "merge");
  return true;
}

/** A paid delivery that names a missing member cannot restore their identity. */
async function fileMissingMemberPayment(effect: string, payment: ReturnType<typeof heldMembershipPayment>, reason: string): Promise<void> {
  if (!payment) return;
  await fileHeldMembershipPayment({
    action: "membership.missing_member_payment",
    subjectId: null,
    subjectLabel: null,
    detail: { effect, reason },
  }, payment);
}

/**
 * 🛑 THE ONE DELIBERATE JOURNEY THAT UN-ARCHIVES SOMEBODY: an archived person
 * may rejoin, and this tells that apart from a stale mandate without weakening
 * `refuseIfArchived`. They are different Stripe objects:
 *
 *   STALE MANDATE  an old subscription nobody cancelled fires
 *                  `invoice.payment_succeeded` or `customer.subscription.updated`
 *                  → `renew_membership` / `resume_membership`. Those settlements
 *                  have no marker, cannot have one, and STILL REFUSE.
 *
 *   REJOIN         the person filled in the join form, so the server created a
 *                  NEW Checkout Session with this member's id in its metadata
 *                  (createMembershipCheckout). Only `checkout.session.completed`
 *                  carries it, and only our own server can write it.
 *
 * Two agreement checks; the SECOND does the real work. The marker and
 * `memberId` are written together, so comparing them only catches a future
 * refactor. The check against the DATABASE matters: if this subscription is
 * already somebody's, the session is not a fresh rejoin. A genuine rejoin's
 * subscription belongs to no membership row yet, because the join flow wrote
 * nothing before the payment.
 *
 * Consents are NOT restored: `reinstateMemberForRejoin` shares the write with
 * the staff path so §29 cannot be half-applied. The only consent is the tick
 * from the form, stamped today.
 *
 * Called BEFORE `refuseIfArchived`, so the guard passes on its own terms. A
 * non-rejoin, or a mismatched marker, reaches the guard unchanged.
 */
async function reinstateIfRejoining(s: Extract<Settlement, { kind: "activate_membership" }>): Promise<void> {
  if (!s.rejoinMemberId || !UUID_RE.test(s.rejoinMemberId)) return;
  if (s.memberId && s.memberId !== s.rejoinMemberId) return;
  const [rejoining] = await db.select({ id: members.id }).from(members).where(and(eq(members.id, s.rejoinMemberId), isNull(members.deletedAt))).limit(1);
  if (!rejoining) return;
  const alreadyHeld = await subscriptionHolder(s.subscriptionId);
  if (alreadyHeld && alreadyHeld !== s.rejoinMemberId) return;

  // The tier by NAME. An id in the trail is a lookup the office cannot do —
  // `member.tier_changed` records "UK member", not a UUID, and this entry is
  // read by the same people in the same list.
  let tier: string | null = null;
  if (s.tierId) {
    const [t] = await db.select({ name: membershipTiers.name }).from(membershipTiers).where(eq(membershipTiers.id, s.tierId)).limit(1);
    tier = t?.name ?? null;
  }
  const { reinstateMemberForRejoin } = await import("./member-archive.js");
  const res = await reinstateMemberForRejoin(s.rejoinMemberId, { tier, subscriptionId: s.subscriptionId });
  if (!res.ok) return;
  // The form's tick, stamped today. Nothing was restored — see §29.
  const { setRejoinMarketing } = await import("./email-prefs.js");
  await setRejoinMarketing(s.rejoinMemberId, s.rejoinMarketingOptIn);
  // The old mandate is NOT cancelled here. `activate_membership` does it for
  // every activation, rejoin or not — see `supersededMandateIds`.
}


/**
 * The three columns that carry "this renewal is waiting to be confirmed", as one
 * patch, so no settlement can clear two of them and leave the third.
 *
 * 🛑 THE URL IS THE HALF THAT MATTERS. A row keeping `payment_action_url`
 * after the flag has gone is a live link to somebody's invoice sitting in a
 * table for ever; a row keeping the flag with no URL is an ask with no way to
 * answer it. They go together or not at all.
 */
const CLEAR_PAYMENT_ACTION = { paymentActionRequiredAt: null, paymentActionInvoiceId: null, paymentActionUrl: null } as const;

/** What `applySettlement` reports: the settlement's kind and the rows it changed. */
/** `refused`: not settled, because the payment did not match what was owed. */
type Applied = { applied: Settlement["kind"]; changed: number; refused?: "amount_mismatch" };

/** The signed-out join form's box, as the Checkout that carried it proves it:
 *  only on a payment that activated or renewed a membership. It never overturns
 *  a recorded answer (`setJoinMarketing`). */
async function recordJoinMarketing(applied: Applied, memberId: string | null | undefined, optIn: boolean | undefined, tickedAt?: Date): Promise<Applied> {
  if (optIn === undefined || !applied.changed || !memberId || !UUID_RE.test(memberId)) return applied;
  const { setJoinMarketing } = await import("./email-prefs.js");
  await setJoinMarketing(memberId, optIn, new Date(), tickedAt);
  return applied;
}

/** Apply a settlement to the DB. Idempotent: re-delivered events are safe. */
export async function applySettlement(s: Settlement): Promise<Applied> {
  switch (s.kind) {
    case "settle_contribution": {
      const applied = await applySettleContribution(s);
      // LAST: after the guest link, receipt and every other follow-on effect,
      // so a refund that beat the payment finds its payer and its notice.
      if (s.paymentIntentId && !applied.refused) await reconcileRefunds(s.paymentIntentId, applied.changed);
      return applied;
    }
    case "activate_membership":
      return recordJoinMarketing(await applyActivateMembership(s), s.memberId, s.joinMarketing, s.joinTickedAt);
    case "start_autorenewal":
      return applyStartAutorenewal(s);
    case "renew_membership": {
      const applied = await applyRenewMembership(s);
      if (s.invoiceId) await reconcileInvoiceRefund(s.invoiceId, applied.changed);
      return recordJoinMarketing(applied, s.subscriptionMemberId, s.joinMarketing, s.joinTickedAt);
    }
    case "cancel_membership":
      return applyCancelMembership(s);
    case "resume_membership":
      return applyResumeMembership(s);
    case "invoice_no_longer_open":
      return applyInvoiceNoLongerOpen(s);
    case "payment_failed":
      return applyPaymentFailed(s);
    case "payment_action_required":
      return applyPaymentActionRequired(s);
    case "record_dispute":
    case "record_refund":
      return applyMoneyReturned(s);
    case "record_refund_outcome": {
      if (s.outcome === "failed") {
        const changed = await releaseFailedRefund(s);
        // Another claim waiting on this payment may be finishable now. Also on a
        // redelivery, in case the last re-read failed.
        await reconcileRefunds(s.paymentIntentId, changed);
        return { applied: s.kind, changed };
      }
      const held = await settleRefund(s);
      if (held) await reconcileRefunds(s.paymentIntentId, 1);
      return { applied: s.kind, changed: held ? 1 : 0 };
    }
    case "record_card":
      return applyRecordCard(s);
    case "release_expired_booking":
      return applyReleaseExpiredBooking(s);
    case "ignore":
      return { applied: s.kind, changed: 0 };
  }
}

/** `applySettlement` for a `settle_contribution` settlement. */
async function applySettleContribution(s: Extract<Settlement, { kind: "settle_contribution" }>): Promise<Applied> {
  // 🛑 WHAT THE SESSION CHARGED MUST BE WHAT THE ROWS WERE OWED, before any row
  // moves. A mismatch is refused and filed for the office; the rows stay as
  // they are. (`undefined` only on a settlement built by hand: the plan always
  // sets the fields, null when Stripe sent none, and null is refused.)
  if (s.amountTotalPennies !== undefined || s.currency !== undefined) {
    const { exists, owed, memberId, purpose } = await contributionsOwed([s.contributionId, ...(s.alsoContributionIds ?? [])]);
    if (exists && !matchesWhatWasOwed(owed, s)) {
      await fileAmountMismatch({ effect: s.kind, purpose, memberId, expected: owed, paid: s, ref: { contributionId: s.contributionId, paymentIntentId: s.paymentIntentId, invoiceId: s.invoiceId } });
      return { applied: s.kind, changed: 0, refused: "amount_mismatch" };
    }
  }
  // Only flip a row not yet settled, so a re-delivered webhook is a no-op.
  // 🛑 NOR ONE REFUNDED SINCE: the success page opened again, or Stripe
  // redelivering, would otherwise mark money already given back as taken.
  const unsettled = inArray(contributions.status, ["pending", "failed"]);
  // Link the whole checkout at once. A dispute can arrive between webhooks
  // and must see either every companion or none of them.
  const settled = await db
    .update(contributions)
    .set({ status: "succeeded", stripePaymentIntentId: s.paymentIntentId, stripeInvoiceId: s.invoiceId })
    .where(and(inArray(contributions.id, [s.contributionId, ...(s.alsoContributionIds ?? [])]), unsettled))
    .returning({ id: contributions.id });
  const rows = settled.filter((row) => row.id === s.contributionId);
  if (s.paymentIntentId) await reconcileLosses(s.paymentIntentId);

  // The follow-on effects (guest-account linkage, fee marking) are driven by
  // the contribution's CURRENT state, not by whether *this* delivery flipped
  // it: the flip commits on its own, so a retry after a partial failure must
  // still complete them. Each step is a no-op once applied, with a conditional
  // UPDATE as the once-only gate.
  const [c] = await db
    .select({ memberId: contributions.memberId, status: contributions.status, type: contributions.type, metadata: contributions.metadata, paymentIntentId: contributions.stripePaymentIntentId, amountPennies: contributions.amountPennies })
    .from(contributions)
    .where(eq(contributions.id, s.contributionId))
    .limit(1);

  // 🛑 ONE THING PAID TWICE: a second Session for a UKCP fee or a journal
  // purchase already settled by another payment (two Stripe pages open for
  // one line, which a second press now prevents, `closeEarlierCheckout`).
  // The line stays as the first payment left it, refunded since or not;
  // the second is recorded and refunded.
  if ((c?.status === "succeeded" || c?.status === "refunded") && onePaymentOf(c) && s.paymentIntentId && c.paymentIntentId && s.paymentIntentId !== c.paymentIntentId) {
    await refundSecondPayment({ ...c, id: s.contributionId }, s.paymentIntentId, s.amountTotalPennies ?? c.amountPennies);
    return { applied: s.kind, changed: 0 };
  }

  if (c?.status === "succeeded") {
    // Guest payment: materialise the account from the payment email and
    // attach it. Only a journal purchase offers account access. The returning
    // row gates the invite to one attempt even under concurrent deliveries or
    // a retry. A purchase given back as a repeat never sends an invite.
    const journalPurchase = c.type === "article_purchase" || c.type === "issue_purchase";
    const recordingPurchase = c.type === "event_ticket" && c.metadata?.recording === true;
    let invite: { memberId: string; email: string } | null = null;
    if (!c.memberId && s.customerEmail) {
      const { findOrCreateMemberByEmail } = await import("./members.js");
      const buyer = await findOrCreateMemberByEmail(s.customerEmail, s.customerName);
      // Linking signs nobody in: the address is only what the payer typed
      // (`claimCheckoutSession`). Any new access link goes to their inbox.
      const linked = await db
        .update(contributions)
        .set({ memberId: buyer.id })
        .where(and(eq(contributions.id, s.contributionId), isNull(contributions.memberId)))
        .returning({ id: contributions.id });
      if (linked[0] && journalPurchase) invite = { memberId: buyer.id, email: s.customerEmail };
    }

    // 🛑 A JOURNAL PURCHASE ITS BUYER ALREADY HOLDS: two signed-out tabs
    // paid for one article, say, settling to one account. Given back, with
    // no receipt and no invite: the purchase it repeats has both.
    // The same for a recording bought twice (services/event-recording-sales.ts).
    const repeats = journalPurchase || recordingPurchase ? await repeatPurchaseOf(s.contributionId) : null;
    if (repeats) {
      const [payer] = await db.select({ memberId: contributions.memberId }).from(contributions).where(eq(contributions.id, s.contributionId)).limit(1);
      await refundSecondPaymentLine(s.contributionId, payer?.memberId ?? null, onePaymentOf(c)?.what ?? "one item");
      // Buying it again is how an archived reader asks to get back to it: the
      // link goes out for the purchase they still hold.
      if (journalPurchase) {
        const { sendRestoreLink } = await import("./payment-emails.js");
        await sendRestoreLink(repeats, s.contributionId).catch((e) => console.error(`[stripe] no restoring link (${e instanceof Error ? e.message : String(e)})`));
      }
      return { applied: s.kind, changed: rows.length };
    }

    if (invite) {
      const { sendPurchaseAccessLink } = await import("./password-reset.js");
      await sendPurchaseAccessLink(invite.memberId, invite.email, { baseUrl: baseUrl() });
    }

    // A signed-out donor's Gift Aid declaration names the same person the
    // gift now does, so it is on their record with the gift. Read off the
    // row rather than this delivery's link, so a retry completes it; a no-op
    // once set, and for a declaration that already names someone.
    if (c.type === "donation") {
      const [payer] = await db.select({ memberId: contributions.memberId }).from(contributions).where(eq(contributions.id, s.contributionId)).limit(1);
      if (payer?.memberId) {
        await db
          .update(giftAidDeclarations)
          .set({ memberId: payer.memberId })
          .where(and(eq(giftAidDeclarations.contributionId, s.contributionId), isNull(giftAidDeclarations.memberId)));
      }
    }

    // A settled UKCP fee also marks the linked renewal's fee paid (the
    // submission id rides in the contribution metadata). Guarded on
    // feePaid=false so a re-delivery is a true no-op (feePaidAt stays stable).
    //
    // 🛑 AND THE PAYMENT IS WHAT SUBMITS IT: the member's Pay button only
    // opens Checkout, so a draft goes to the Registration Officer, with its
    // receipt, here and nowhere else. Read off the row like the steps
    // above, so a retry completes it; once only (`submitPaidAccreditation`).
    const subId = c.type === "registration_fee" ? (c.metadata as Record<string, unknown> | null)?.submissionId : null;
    // 🛑 A FEE ALREADY PAID by another line (the office's record, or another
    // page): this payment is on the ledger and given back, with no receipt
    // (`secondFeePaymentOf`).
    if (typeof subId === "string" && (await secondFeePaymentOf(s.contributionId))) {
      await refundSecondPaymentLine(s.contributionId, c.memberId, ONE_PAYMENT.registration_fee?.what ?? "one UKCP fee");
      return { applied: s.kind, changed: rows.length };
    }
    if (typeof subId === "string") {
      await db
        .update(accreditationSubmissions)
        .set({ feePaid: true, feePaidAt: new Date(), updatedAt: new Date() })
        .where(and(eq(accreditationSubmissions.id, subId), eq(accreditationSubmissions.feePaid, false)));
      const { submitPaidAccreditation } = await import("./accreditation.js");
      await submitPaidAccreditation(subId);
    }

    // 🛑 THE PAYER'S OWN COPY, AND THE ONLY ONE THEY GET: Stripe's receipts
    // are off, so this confirms a ticket and receipts a gift or purchase.
    // After the guest linkage above, which gives a guest the member row the
    // email is logged against. Once per row whichever of the webhook and the
    // success page runs first; a mail fault never fails the settlement.
    const { sendSettlementEmails } = await import("./payment-emails.js");
    await sendSettlementEmails([s.contributionId, ...(s.alsoContributionIds ?? [])]);
  }
  return { applied: s.kind, changed: rows.length };
}

/**
 * A first membership on a record with no password ends every session on it:
 * the account opens from here only through the welcome email's set-password
 * link (`accountPathFor`), which proves the address.
 */
async function endSessionsIfPasswordless(memberId: string | null): Promise<void> {
  if (!memberId) return;
  const { hasPassword } = await import("./password-reset.js");
  if (await hasPassword(memberId)) return;
  const { invalidateOtherSessions } = await import("./auth.js");
  await invalidateOtherSessions(memberId);
}

/** A deleted mandate can still have an invoice or its original Checkout
 * session in flight. Neither can give it permission to collect again. */
async function failedRenewalHolder(subscriptionId: string) {
  const [row] = await db.select({ memberId: memberships.memberId }).from(memberships).where(eq(memberships.failedRenewalSubscriptionId, subscriptionId)).limit(1);
  return row?.memberId ?? null;
}

/** `applySettlement` for a `activate_membership` settlement. */
async function applyActivateMembership(s: Extract<Settlement, { kind: "activate_membership" }>): Promise<Applied> {
  // 🛑 THE SESSION MUST HAVE CHARGED THE TIER'S PRICE (see `applySettleContribution`).
  if (s.amountTotalPennies !== undefined || s.currency !== undefined) {
    // What this Session was opened to charge (its own metadata), else the tier's
    // price now. A Session naming no tier cannot be checked, so it is refused. One
    // naming a tier that does not exist is left to fail the foreign key as before,
    // which Stripe retries (it is not a price to compare).
    const stamped = s.owedPennies != null && s.owedCurrency ? { pennies: s.owedPennies, currency: s.owedCurrency } : null;
    const owed = stamped ?? (s.tierId ? await tierOwed(s.tierId) : null);
    if (!s.tierId || (owed && !matchesWhatWasOwed(owed, s))) {
      await fileAmountMismatch({ effect: s.kind, purpose: "Membership", memberId: s.memberId, expected: owed, paid: s, ref: { tierId: s.tierId, subscriptionId: s.subscriptionId, invoiceId: s.invoiceId } });
      return { applied: s.kind, changed: 0, refused: "amount_mismatch" };
    }
  }
  if (await failedRenewalHolder(s.subscriptionId)) return { applied: s.kind, changed: 0 };
  const holder = s.memberId ?? (await subscriptionHolder(s.subscriptionId));
  await reinstateIfRejoining(s);
  if (await refuseIfArchived(holder, s.kind, s.subscriptionId, heldMembershipPayment(s))) return { applied: s.kind, changed: 0 };
  // The row being paid for, else the row holding this subscription.
  //
  // 🛑 NOT `currentMembershipFirst`, the order every "their membership"
  // read uses: it puts a lapsed renewer's unpaid pending row (the one the join
  // just wrote) behind their old lapsed one. This read wants the row a join
  // WROTE, so: the ACTIVE row first (`memberships_one_active_per_member` lets
  // no other row become active beside it, and after a merge the newest row is
  // not always the live one), then a PENDING one, then the newest.
  const cols = { id: memberships.id, status: memberships.status, startedAt: memberships.startedAt, stripeSubscriptionId: memberships.stripeSubscriptionId, pendingTierId: memberships.pendingTierId, currentPeriodEnd: memberships.currentPeriodEnd };
  const existing = s.memberId
    ? await db
        .select(cols)
        .from(memberships)
        .where(eq(memberships.memberId, s.memberId))
        .orderBy(sql`case ${memberships.status} when 'active' then 0 when 'pending' then 1 else 2 end`, desc(memberships.createdAt))
        .limit(1)
    : await db.select(cols).from(memberships).where(eq(memberships.stripeSubscriptionId, s.subscriptionId)).limit(1);
  // 🛑 ONE MEMBERSHIP PAID FOR TWICE: two Stripe pages open at once (two
  // tabs, pressed before either was paid), both paid. The one that settled
  // first is the membership; this one is ended and its payment given back
  // (`secondSubscriptionOf`). Before the staleness check, which would refuse
  // a second join's Session without ending its subscription, and before the
  // supersede below, which would end the FIRST, paid, with nothing refunded.
  const second = existing[0] && holder ? await secondSubscriptionOf(existing[0], s.subscriptionId) : null;
  if (second && holder) {
    await refundSecondSubscription(holder, existing[0]!.stripeSubscriptionId!, second);
    return { applied: s.kind, changed: 0 };
  }
  // 🛑 A REPLAYED OLD SESSION STOPS HERE — see `isStaleActivation`. Before the
  // supersede read below, because the whole harm of a replay is what that read
  // then hands to `cancelMandates`: the member's LIVE mandate.
  if (existing[0] && isStaleActivation(existing[0], s)) {
    if (holder) await fileSupersededMandate(holder, s.subscriptionId, { effect: s.kind, reason: "checkout session older than the membership it would replace" }, heldMembershipPayment(s));
    return { applied: s.kind, changed: 0 };
  }
  // 🛑 READ BEFORE THE WRITE BELOW, which stamps the new subscription id over
  // the row and so erases the very id we are about to end. Acted on after, so
  // a Stripe failure cannot cost somebody the membership they just paid for.
  const superseded = await supersededMandateIds(holder, s.subscriptionId);
  if (existing[0]) {
    // The tier comes from the Checkout Session, so it is what they bought (a
    // rejoiner may come back on a different rate).
    //
    // `renewalType: "auto"`, as the INSERT below writes: there is a live
    // subscription, and `autoRenews` (services/account.ts) reads this.
    //
    // 🛑 `started_at` IS KEPT WHENEVER THERE IS ONE, stamped only where it is
    // missing. People's list and the member's timeline draw "Joined" from it
    // (services/members.ts), and a WordPress-imported row has no subscription
    // id, so re-stamping on a subscription change would make a founding member
    // read "Joined today". It is also `isStaleActivation`'s floor, so a
    // redelivery must not move it.
    //
    // The row must still belong to the same person and hold the same
    // subscription. If a merge moved it or another activation got there
    // first, decide again on the committed state.
    const startNow = !existing[0].startedAt;
    const held = existing[0].stripeSubscriptionId;
    // 🛑 A STAFF MOVE THAT WAS WAITING FOR THIS RENEWAL: "Renew now" bought the
    // waiting tier (`startJoin`), so the move is applied below, as a move, with
    // its history row, rather than written here as a bare tier. A Session for
    // any other tier supersedes the move. Applied only when the year it waited
    // for is over: an activation for a period still running (a card captured
    // ahead of the renewal, adopted early) leaves the move for the renewal.
    const forPending = existing[0].pendingTierId != null && s.tierId === existing[0].pendingTierId;
    const periodAhead = existing[0].currentPeriodEnd != null && existing[0].currentPeriodEnd.getTime() > Date.now();
    const pendingPaid = held !== s.subscriptionId && forPending && !periodAhead;
    // A subscription already held has had its bought tier recorded. A later
    // staff tier change or waiting move takes precedence over this Session's
    // original tier. A paid pending move and the subscription stamp commit
    // together, so a retry never needs to write tier or pending move columns.
    const tierCols = held === s.subscriptionId || forPending
      ? {}
      : { ...(s.tierId ? { tierId: s.tierId } : {}), ...(existing[0].pendingTierId && s.tierId ? NO_PENDING_MOVE : {}) };
    const row = existing[0];
    const pendingTierMoves = pendingPaid ? await import("./pending-tier-move.js") : null;
    const { activated, pendingMove } = await db.transaction(async (tx) => {
      const activated = await tx
        .update(memberships)
        .set({ status: "active", stripeSubscriptionId: s.subscriptionId, renewalType: "auto", updatedAt: new Date(), ...(startNow ? { startedAt: new Date() } : {}), ...tierCols })
        .where(and(
          eq(memberships.id, row.id),
          holder ? eq(memberships.memberId, holder) : undefined,
          held ? eq(memberships.stripeSubscriptionId, held) : isNull(memberships.stripeSubscriptionId),
          sql`${memberships.failedRenewalSubscriptionId} is distinct from ${s.subscriptionId}`,
          pendingPaid ? eq(memberships.pendingTierId, row.pendingTierId!) : undefined,
        ))
        .returning({ id: memberships.id });
      if (!activated.length) return { activated, pendingMove: null };
      const pendingMove = pendingTierMoves ? await pendingTierMoves.applyPendingTierMoveInTransaction(tx, row.id, { expectedPendingId: row.pendingTierId! }) : null;
      if (!startNow || row.status !== "pending") return { activated, pendingMove };

      // Only the first successful activation can consume the proposed names.
      // A duplicate delivery, a losing payment or a different membership cannot.
      const attempts = await tx.delete(pendingJoinNames).where(eq(pendingJoinNames.membershipId, row.id)).returning();
      const paid = attempts.find((attempt) => attempt.attemptId === s.joinAttemptId);
      if (paid && holder && holder === s.memberId) {
        const { firstName, lastName } = paid;
        await tx.update(members).set({ firstName, lastName, fullName: `${firstName} ${lastName}`, updatedAt: new Date() }).where(and(
          eq(members.id, holder), eq(members.filingState, "member"), isNull(members.deletedAt),
          notExists(tx.select({ id: authCredentials.id }).from(authCredentials).where(and(
            eq(authCredentials.memberId, holder), eq(authCredentials.type, "password"),
          ))),
        ));
      }
      return { activated, pendingMove };
    });
    if (!activated.length) return applySettlement(s);
    if (pendingTierMoves) await pendingTierMoves.completePendingTierMove(pendingMove);
    await recordActivationOn(holder, s);
    if (holder) await cancelMandates(holder, superseded, "activation");
    await completeActivation(s.subscriptionId, holder);
    // 🛑 NOT A WELCOME FOR A MEMBERSHIP THAT ALREADY EXISTED. A row with a
    // start date is a renewal (every migrated member's first "Renew now"),
    // and "Welcome to the <short name>" is guarded only by `alreadySent`. Nothing
    // is sent in its place: the renewal receipt is `renew_membership`'s job
    // and fires only on `subscription_cycle`.
    if (startNow) {
      await endSessionsIfPasswordless(s.memberId);
      await sendMembershipWelcome(s.memberId);
    }
    return { applied: s.kind, changed: 1 };
  }
  if (s.memberId && s.tierId) {
    // Their first membership row, so a contact (a rejoining archived
    // contact, whom the reinstate above filed back as one) is filed `member`.
    const memberId = s.memberId;
    const row = { memberId, tierId: s.tierId, status: "active" as const, renewalType: "auto" as const, stripeSubscriptionId: s.subscriptionId, startedAt: new Date() };
    const { fileAsMember } = await import("./member-archive.js");
    const inserted = await db.transaction(async (tx) => {
      // Hold the member through the first insert so an erasure that won since
      // the earlier read becomes a refusal instead of a foreign key error.
      const [eligible] = await tx
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.id, memberId), isNull(members.deletedAt), ne(members.filingState, "archived")))
        .for("no key update");
      if (!eligible) return false;
      await tx.insert(memberships).values(row);
      await fileAsMember(tx, memberId);
      return true;
    });
    if (!inserted) {
      await refuseIfArchived(memberId, s.kind, s.subscriptionId, heldMembershipPayment(s));
      return { applied: s.kind, changed: 0 };
    }
    await recordActivationOn(holder, s);
    if (holder) await cancelMandates(holder, superseded, "activation");
    await completeActivation(s.subscriptionId, holder);
    await endSessionsIfPasswordless(s.memberId);
    await sendMembershipWelcome(s.memberId);
    return { applied: s.kind, changed: 1 };
  }
  // Nothing was recorded, so nothing was superseded: an activation that
  // wrote no membership row has not replaced anybody's mandate.
  return { applied: s.kind, changed: 0 };
}

/** `applySettlement` for a `start_autorenewal` settlement. */
async function applyStartAutorenewal(s: Extract<Settlement, { kind: "start_autorenewal" }>): Promise<Applied> {
  // Every id below belongs to a member; without one there is no membership
  // to attach a card to and nothing this settlement can honestly do.
  if (!s.memberId) return { applied: s.kind, changed: 0 };
  if (await refuseIfArchived(s.memberId, s.kind)) return { applied: s.kind, changed: 0 };

  // 🛑 WHOSE CUSTOMER THE MEMBERSHIP IS ON IS READ BEFORE ANYTHING IS
  // WRITTEN. `createCardSetupCheckout` mints a NEW Stripe Customer per
  // attempt, so two tabs make two customers; stamping whichever arrived last
  // would point the member at a customer with a card and no subscription
  // while the first went on billing them, and the Billing Portal would open
  // on the wrong one.
  //
  // A PaymentMethod saved by a SetupIntent belongs to the customer it was
  // saved on and cannot be re-attached to another, so the loser is filed and
  // stopped. Never re-pointed.
  const [holderRow] = await db.select({ customer: members.stripeCustomerId }).from(members).where(eq(members.id, s.memberId)).limit(1);
  if (holderRow?.customer && holderRow.customer !== s.customerId) {
    await recordAudit({
      actor: null,
      action: "membership.autorenewal_not_started",
      subjectId: s.memberId,
      subjectLabel: await memberLabel(s.memberId),
      detail: { reason: "a second card-setup session; the membership is already on another Stripe customer", customerId: holderRow.customer, ignoredCustomerId: s.customerId },
    });
    return { applied: s.kind, changed: 0 };
  }

  // The SetupIntent is where the saved card actually is. Expanded, because
  // the brand and last four are what the account dashboard's payment line
  // and `awaitsCard` both read — a bare retrieve hands back an id string.
  const intent = await getStripe().setupIntents.retrieve(s.setupIntentId, { expand: ["payment_method"] });
  const pm = intent.payment_method;
  const paymentMethodId = idOf(pm);
  const card = pm && typeof pm === "object" ? pm.card : null;
  if (!paymentMethodId) return { applied: s.kind, changed: 0 };

  // 🛑 STAMPED ONLY WHERE IT IS STILL NULL. The guard above has established
  // that any stored id is this same customer, and the conditional write is
  // the second lock: two deliveries racing each other cannot interleave into
  // a re-point, because the loser's UPDATE matches no row. It survives every
  // failure below, so a retry — Stripe's, or the member's own second press —
  // finds the customer rather than minting one.
  await db
    .update(members)
    .set({ stripeCustomerId: s.customerId, updatedAt: new Date() })
    .where(and(eq(members.id, s.memberId), isNull(members.stripeCustomerId)));
  // The default for everything billed to this customer afterwards, which is
  // what makes the subscription below collectable without naming the card
  // again at every renewal.
  await getStripe().customers.update(s.customerId, { invoice_settings: { default_payment_method: paymentMethodId } });

  // `currentMembershipFirst`, the order `ownBillableMembership` and
  // `ownCardPrompt` both use, so the row the card is attached to is the row
  // the member was shown when they were asked for it.
  const [ms] = await db
    .select({
      id: memberships.id,
      tierId: sql<string>`${renewalTierId}`,
      sub: memberships.stripeSubscriptionId,
      periodEnd: memberships.currentPeriodEnd,
      priceId: membershipTiers.stripePriceId,
      currency: membershipTiers.currency,
    })
    .from(memberships)
    // 🛑 A staff move waiting for the renewal prices the subscription: the
    // first invoice IS that renewal (pending-tier-move.ts `renewalTierId`).
    .innerJoin(membershipTiers, eq(membershipTiers.id, renewalTierId))
    .where(eq(memberships.memberId, s.memberId))
    .orderBy(currentMembershipFirst())
    .limit(1);
  if (!ms) return { applied: s.kind, changed: 0 };

  // The expiry rides with the brand and the four digits, from the same
  // object: the expiring-card notice needs it.
  const cardCols = card ? { cardBrand: card.brand, cardLast4: card.last4, cardExpMonth: card.exp_month, cardExpYear: card.exp_year } : {};

  // 🛑 A SECOND SUBSCRIPTION WOULD BILL THE MEMBER TWICE, so a row that
  // already has one takes the card and stops. That covers the redelivery
  // Stripe makes of every event, the success redirect racing the webhook,
  // and a member who presses the button in two tabs.
  if (ms.sub) {
    await db.update(memberships).set({ ...cardCols, updatedAt: new Date() }).where(eq(memberships.id, ms.id));
    return { applied: s.kind, changed: 0 };
  }

  // Seconds since the epoch, which is what `billing_cycle_anchor` takes.
  // Only a FUTURE date: Stripe refuses a past anchor, and the alternative —
  // creating the subscription with no anchor — bills the member today, which
  // is the one thing this flow promises will not happen.
  const anchor = ms.periodEnd && ms.periodEnd.getTime() > Date.now() ? Math.floor(ms.periodEnd.getTime() / 1000) : null;
  if (!ms.priceId || !anchor) {
    // The card IS saved, but nothing will collect on it, so this is filed for
    // somebody to act on. Both reasons are races: `ownCardCaptureUrl` refuses
    // a priceless tier and an OVERDUE member (who is offered "Renew now")
    // before Stripe is called, so arriving here means the office cleared the
    // Price, or the renewal date passed, between the ask and the answer.
    await db.update(memberships).set({ ...cardCols, updatedAt: new Date() }).where(eq(memberships.id, ms.id));
    await recordAudit({
      actor: null,
      action: "membership.autorenewal_not_started",
      subjectId: s.memberId,
      subjectLabel: await memberLabel(s.memberId),
      detail: { reason: !ms.priceId ? "the tier has no Stripe Price" : "the renewal date has already passed", customerId: s.customerId },
    });
    return { applied: s.kind, changed: 0 };
  }

  // 🛑 THE CARD IS RECORDED BEFORE THE SUBSCRIPTION IS ASKED FOR, so a
  // Stripe refusal below leaves a row that says what is true — the card IS
  // on file — rather than one that denies it. The webhook 500s on that
  // refusal and Stripe retries for three days, which is the recovery; the
  // member's own page meanwhile states the card and promises no renewal.
  await db.update(memberships).set({ ...cardCols, updatedAt: new Date() }).where(eq(memberships.id, ms.id));

  // 🛑 `proration_behavior: "none"` WITH THE FUTURE ANCHOR: the first invoice
  // falls on the day the membership already paid for runs out; without
  // `"none"` Stripe would raise a pro-rata invoice today.
  //
  // The IDEMPOTENCY KEY makes the retry safe: a create whose response was
  // lost is answered with the original subscription, not a second one (two
  // charges a year for ever). Keyed on the SetupIntent, one per capture.
  //
  // 🛑 A REFUSAL IS FILED BEFORE IT IS RE-THROWN. The throw makes the webhook
  // 500 and Stripe retry for three days; if every retry fails (the Price
  // archived, the card unusable for subscriptions, the customer deleted), the
  // audit row is the office's only signal. Written once per setup session,
  // not per retry: the dedupe reads this settlement's own entries.
  let sub: Stripe.Subscription;
  try {
    sub = await getStripe().subscriptions.create(
      {
        customer: s.customerId,
        items: [{ price: ms.priceId }],
        default_payment_method: paymentMethodId,
        billing_cycle_anchor: anchor,
        proration_behavior: "none",
        // `owedPennies: 0`: nothing is charged now (the first invoice is the
        // £0 one before the anchor), and an invoice that overtakes the row's
        // subscription stamp is adopted and checked against THIS, not the
        // tier's price (`applyActivateMembership`).
        metadata: { memberId: s.memberId, tierId: ms.tierId, owedPennies: "0", owedCurrency: ms.currency },
      },
      { idempotencyKey: `card-setup-${s.setupIntentId}` },
    );
  } catch (err) {
    const already = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.action, "membership.autorenewal_not_started"), eq(auditLog.subjectId, s.memberId), sql`${auditLog.detail} ->> 'setupIntentId' = ${s.setupIntentId}`))
      .limit(1);
    if (!already.length) {
      await recordAudit({
        actor: null,
        action: "membership.autorenewal_not_started",
        subjectId: s.memberId,
        subjectLabel: await memberLabel(s.memberId),
        detail: { reason: `Stripe refused the subscription: ${err instanceof Error ? err.message : String(err)}`, setupIntentId: s.setupIntentId, customerId: s.customerId },
      });
    }
    throw err;
  }

  await db
    .update(memberships)
    .set({ stripeSubscriptionId: sub.id, renewalType: "auto", updatedAt: new Date() })
    .where(eq(memberships.id, ms.id));
  await recordAudit({
    actor: null,
    action: "membership.autorenewal_started",
    subjectId: s.memberId,
    subjectLabel: await memberLabel(s.memberId),
    detail: { subscriptionId: sub.id, firstBilledOn: ms.periodEnd!.toISOString(), card: card ? `${card.brand} ····${card.last4}` : null },
  });
  return { applied: s.kind, changed: 1 };
}

/** `applySettlement` for a `renew_membership` settlement. */
async function applyRenewMembership(s: Extract<Settlement, { kind: "renew_membership" }>): Promise<Applied> {
  // 🛑 THE FIRST INVOICE CAN ARRIVE BEFORE THE CHECKOUT SESSION THAT CAUSED
  // IT. Stripe generates `invoice.payment_succeeded` first (the session
  // completes because the invoice paid) and delivery is not ordered. Every
  // write below matches on `memberships.stripe_subscription_id`, which only
  // `activate_membership` stamps (null on a WordPress-imported row, last
  // year's id on a rejoin), so the invoice would match nothing, and a 200 on
  // `changed: 0` means Stripe never retries: an old renewal date, no card, no
  // receipt, then a lapse.
  //
  // So an unmatched FIRST invoice adopts its subscription. The ids come from
  // `subscription_data.metadata` (`invoiceSubscriptionMetadata`), minted by
  // this server over the same verified signature, and it runs the REAL
  // `activate_membership`, so the start date, superseded mandates, staleness
  // floor and welcome are the ones that path gets right.
  //
  // 🛑 SCOPED TO `subscription_create`, the ordering window. A later cycle's
  // invoice for a subscription no row carries is a lost id, and re-pointing a
  // membership on the strength of it is not this code's claim to make.
  //
  // 🛑 A REJOIN IS LEFT TO THE SESSION. Only the session carries
  // `rejoinMemberId`, so an archived member's adoption is refused by
  // `refuseIfArchived`, this settles nothing, and the session does the whole
  // job when it lands (renewal date and receipt via `completeActivation`).
  let renewHolder = (await subscriptionHolder(s.subscriptionId)) ?? (await failedRenewalHolder(s.subscriptionId));
  if (!renewHolder && s.billingReason === "subscription_create") {
    // Strict: a first invoice naming a merged-away record is NOT adopted
    // (its Session is refused and ends the subscription); only the payment
    // is recorded, against the survivor.
    const adoptee = await memberForInvoice(s.subscriptionMemberId ?? null, s.customerId ?? null, false);
    if (adoptee) {
      await applySettlement({
        kind: "activate_membership",
        subscriptionId: s.subscriptionId,
        invoiceId: s.invoiceId,
        customerId: s.customerId ?? null,
        memberId: adoptee,
        ...(s.joinAttemptId ? { joinAttemptId: s.joinAttemptId } : {}),
        tierId: s.subscriptionTierId ?? null,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
        occurredAt: s.occurredAt ?? null,
        // The first invoice is the payment: it is checked like the Session's, or a
        // refused Session would be activated by its invoice. (`currency` undefined
        // is a settlement built by hand, which carries no amount to check.)
        ...(s.currency !== undefined
          ? { amountTotalPennies: s.amountPaidPennies, currency: s.currency, owedPennies: s.subscriptionOwedPennies ?? null, owedCurrency: s.subscriptionOwedCurrency ?? null }
          : {}),
      });
      renewHolder = await subscriptionHolder(s.subscriptionId);
    }
  }
  // Before the two refusals below: they refuse the membership, never the
  // money, which is in the Society's account either way.
  await recordMembershipPayment(s, renewHolder);
  if (!renewHolder && s.subscriptionMemberId) {
    const named = s.subscriptionMemberId;
    if (!UUID_RE.test(named)) {
      await fileMissingMemberPayment(s.kind, heldMembershipPayment(s), "member identifier invalid");
      return { applied: s.kind, changed: 0 };
    }
    const [member] = await db.select({ id: members.id }).from(members).where(eq(members.id, named)).limit(1);
    if (!member) {
      await fileMissingMemberPayment(s.kind, heldMembershipPayment(s), "member record missing");
      return { applied: s.kind, changed: 0 };
    }
  }
  if (await refuseIfArchived(renewHolder, s.kind, undefined, heldMembershipPayment(s))) return { applied: s.kind, changed: 0 };
  // The backstop. Returns 0 rather than throwing, which is what stops Stripe
  // redelivering an invoice that can never settle — see `isSupersededMandate`.
  if (await refuseIfSuperseded(renewHolder, s.subscriptionId, s.kind, heldMembershipPayment(s))) return { applied: s.kind, changed: 0 };
  // A successful charge clears any prior failure flag and re-confirms active.
  //
  // 🛑 AND IT CLEARS THE CONFIRM-YOUR-RENEWAL ASK, whichever invoice paid: the
  // subscription has collected, so nothing on it is outstanding, and "Confirm
  // your renewal" against a paid invoice can only confuse.
  //
  // 🛑 THE RENEWAL DATE ONLY MOVES FORWARD. An earlier period's invoice paid
  // late, after a later one, carries the earlier period's end; written as it
  // comes, the lapse sweep could then lapse somebody who has paid. `greatest`
  // ignores a NULL, so a first date still lands.
  //
  // 🛑 A MEMBERSHIP SET TO END STAYS ENDING. Auto-renewal turned off leaves
  // the row `cancelled` with Stripe's cancel at the period end; an earlier
  // invoice paid late does not undo that. Made `active`, the record would
  // read live, and the `deleted` event at the period end would overwrite
  // the end date with the day they asked. Only a payment for a period past
  // that end (the cancel cleared below) brings it back.
  // A delayed renewal can buy a later period even after retries stopped.
  // Match in the UPDATE too, in case deletion raced the holder lookup.
  // Old invoices cannot reopen a lapse or touch a replacement subscription.
  const lateRenewal = s.billingReason === "subscription_cycle" && s.currentPeriodEnd && (s.amountPaidPennies ?? 0) > 0
    ? and(
        eq(memberships.failedRenewalSubscriptionId, s.subscriptionId),
        isNull(memberships.stripeSubscriptionId),
        inArray(memberships.status, ["active", "lapsed"]),
        lt(memberships.currentPeriodEnd, s.currentPeriodEnd),
      )
    : undefined;
  const ending = s.currentPeriodEnd
    ? sql`${memberships.status} = 'cancelled' and ${memberships.cancelAt} >= ${s.currentPeriodEnd.toISOString()}::timestamptz`
    : sql`${memberships.status} = 'cancelled' and ${memberships.cancelAt} is not null`;
  const rows = await db
    .update(memberships)
    .set({
      status: sql`case when ${ending} then ${memberships.status} else 'active' end`,
      currentPeriodEnd: s.currentPeriodEnd
        ? sql`greatest(${memberships.currentPeriodEnd}, ${s.currentPeriodEnd.toISOString()}::timestamptz)`
        : undefined,
      paymentFailedAt: null,
      ...CLEAR_PAYMENT_ACTION,
      updatedAt: new Date(),
    })
    .where(or(eq(memberships.stripeSubscriptionId, s.subscriptionId), lateRenewal))
    .returning({ id: memberships.id, memberId: memberships.memberId });
  // 🛑 AN END DATE BEFORE THE PERIOD JUST PAID FOR IS NOT STRIPE'S. Stripe
  // cancels at a period end, so a cancel it still holds is never earlier
  // than the end of a period it has just collected; left in place, the
  // record would say "Ends" on a membership somebody has just paid for. One
  // Stripe holds is at or after that period end, so it stays.
  if (s.currentPeriodEnd) {
    await db
      .update(memberships)
      .set({ cancelAt: null, updatedAt: new Date() })
      .where(and(eq(memberships.stripeSubscriptionId, s.subscriptionId), lt(memberships.cancelAt, s.currentPeriodEnd)));
  }
  // A staff tier change that was waiting for this renewal date applies now the
  // date has moved (pending-tier-move.ts). Best-effort: the nightly job catches
  // it, and the money is already settled.
  if (rows.length && s.currentPeriodEnd) {
    try {
      const { applyDueTierMoves } = await import("./pending-tier-move.js");
      await applyDueTierMoves({ subscriptionId: s.subscriptionId });
    } catch (e) {
      console.error("[settlement] pending tier move not applied", e);
    }
  }
  await captureSubscriptionCard(s.subscriptionId);
  // The receipt fires on a true renewal cycle, and on the FIRST invoice of a
  // membership that already existed ("Renew now" by a long-standing member,
  // whose welcome is suppressed). A first-time joiner gets the welcome.
  //
  // The test is the register: has the Society ever recorded a membership run
  // for this person? `isFirstTimeMember` cannot be asked here, because its
  // second clause finds the row `activate_membership` has just made.
  // `membership_periods` is written by the nightly reconciler and the import,
  // never by a settlement, so it still describes the world before this
  // payment. A member the reconciler has not reached gets no receipt.
  const renewedHolder = rows[0]?.memberId;
  const firstInvoiceOfAnOldMembership =
    s.billingReason === "subscription_create" && renewedHolder != null && (await hasEarlierMembershipRun(renewedHolder));
  if (rows.length && (s.billingReason === "subscription_cycle" || firstInvoiceOfAnOldMembership)) {
    await sendMembershipRenewalReceipt(s.subscriptionId, s.invoiceId, s.currentPeriodEnd, s.amountPaidPennies);
  }
  return { applied: s.kind, changed: rows.length };
}

/**
 * 🛑 IS THIS SUBSCRIPTION EVENT OLDER THAN ONE ALREADY APPLIED? Stripe does not
 * deliver in order, and a redelivery keeps its original `created`, so a
 * `customer.subscription.updated` held back by a failed delivery can land after
 * the member has turned auto-renewal off and turn it back on in the record (or
 * the reverse, so no notice goes before the charge).
 *
 * Stamps the row with the event's time in the same write that asks, so two
 * deliveries cannot both pass. Equal seconds pass (Stripe's `created` is whole
 * seconds), and so does a settlement with no time (one built by hand).
 */
async function staleSubscriptionEvent(subscriptionId: string, occurredAt: Date | null | undefined): Promise<boolean> {
  if (!occurredAt) return false;
  const at = occurredAt.toISOString();
  const stamped = await db
    .update(memberships)
    .set({ stripeSubscriptionEventAt: occurredAt })
    .where(
      and(
        eq(memberships.stripeSubscriptionId, subscriptionId),
        or(isNull(memberships.stripeSubscriptionEventAt), sql`${memberships.stripeSubscriptionEventAt} <= ${at}::timestamptz`),
      ),
    )
    .returning({ id: memberships.id });
  if (stamped.length) return false;
  const [held] = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.stripeSubscriptionId, subscriptionId)).limit(1);
  return Boolean(held);
}

/** `applySettlement` for a `cancel_membership` settlement. */
async function applyCancelMembership(s: Extract<Settlement, { kind: "cancel_membership" }>): Promise<Applied> {
  if (await staleSubscriptionEvent(s.subscriptionId, s.occurredAt)) return { applied: s.kind, changed: 0 };
  // Exhausted retries end collection. The usual lapse sweep owns the end
  // of grace and its notice, measured from the last successful payment.
  // A never-paid join or a member's own cancellation follows the normal
  // cancellation path below.
  if (s.ended && s.retriesExhausted) {
    const detached = await db
      .update(memberships)
      .set({
        failedRenewalSubscriptionId: s.subscriptionId,
        stripeSubscriptionId: null,
        renewalType: "manual",
        cardBrand: null,
        cardLast4: null,
        cardExpMonth: null,
        cardExpYear: null,
        paymentFailedAt: null,
        ...CLEAR_PAYMENT_ACTION,
        updatedAt: new Date(),
      })
      .where(and(
        eq(memberships.stripeSubscriptionId, s.subscriptionId),
        inArray(memberships.status, ["active", "lapsed"]),
        isNull(memberships.cancelAt),
        isNotNull(memberships.currentPeriodEnd),
      ))
      .returning({ id: memberships.id });
    if (detached.length) return { applied: s.kind, changed: detached.length };
  }
  // 🛑 NEVER AN END DATE PAST WHAT WAS PAID FOR. On a failing renewal Stripe
  // has already moved its period on a year (`unpaid`), while
  // `current_period_end` moves only when a payment lands. Taken as Stripe
  // sends it, auto-renewal turned off during the failure would make the
  // member Active for a year nobody paid for, and the `deleted` event below
  // could not correct it (the row is already `cancelled`).
  const cancelAt =
    s.cancelAt == null
      ? undefined
      : s.unpaid
        ? sql`least(${s.cancelAt.toISOString()}::timestamptz, ${memberships.currentPeriodEnd})`
        : s.cancelAt;
  // 🛑 ONLY A MEMBERSHIP THAT HAS NOT ALREADY ENDED. Every mandate Harbour
  // itself ends (at archive, at lapse, at an activation superseding an old
  // one) makes Stripe send `customer.subscription.deleted` back here.
  // Unguarded, it would rewrite a row just filed `lapsed` as `cancelled`,
  // recording a membership that ran out of time as one the member ended;
  // `deriveEnded` (lib/member-status.ts) and the CSV exports carry that
  // distinction and could not tell.
  //
  // It also settles the double delivery a genuine cancellation makes:
  // `customer.subscription.updated` with `cancel_at_period_end` writes
  // `cancelled` with `cancelAt` at the end of the period paid for, and the
  // later `deleted` event's `canceled_at` (the day they ASKED) must not
  // overwrite it.
  const rows = await db
    .update(memberships)
    .set({ status: "cancelled", cancelAt, ...CLEAR_PAYMENT_ACTION, updatedAt: new Date() })
    .where(and(eq(memberships.stripeSubscriptionId, s.subscriptionId), inArray(memberships.status, ["active", "pending"])))
    .returning({ id: memberships.id });
  // 🛑 AND THE ASK GOES EVEN WHEN THE STATUS WRITE DOES NOT. A row already
  // `lapsed` or `cancelled` is the one most likely to carry a stalled
  // renewal, and a cancelled subscription has no invoice anybody can pay.
  await db
    .update(memberships)
    .set({ ...CLEAR_PAYMENT_ACTION, updatedAt: new Date() })
    .where(and(eq(memberships.stripeSubscriptionId, s.subscriptionId), isNotNull(memberships.paymentActionRequiredAt)));
  // 🛑 AND THE END LEAVES NO END DATE PAST THE PAID-THROUGH DATE. Once the
  // subscription is gone nothing more will be paid on it, so a row ALREADY
  // `cancelled` (auto-renewal turned off earlier) whose end date is later than
  // `current_period_end`, written from an unpaid period before the cap above,
  // comes down to what was paid for. A row this event has just cancelled keeps
  // the day Stripe ended it, as before.
  if (s.ended && rows.length === 0) {
    await db
      .update(memberships)
      .set({ cancelAt: sql`${memberships.currentPeriodEnd}`, updatedAt: new Date() })
      .where(
        and(
          eq(memberships.stripeSubscriptionId, s.subscriptionId),
          eq(memberships.status, "cancelled"),
          isNotNull(memberships.currentPeriodEnd),
          sql`${memberships.cancelAt} > ${memberships.currentPeriodEnd}`,
        ),
      );
  }
  return { applied: s.kind, changed: rows.length };
}

/** `applySettlement` for a `resume_membership` settlement. */
async function applyResumeMembership(s: Extract<Settlement, { kind: "resume_membership" }>): Promise<Applied> {
  if (await staleSubscriptionEvent(s.subscriptionId, s.occurredAt)) return { applied: s.kind, changed: 0 };
  const resumeHolder = await subscriptionHolder(s.subscriptionId);
  if (await refuseIfArchived(resumeHolder, s.kind)) return { applied: s.kind, changed: 0 };
  // Same backstop, same reason: this flips a row to `active` too, so a
  // superseded row reaches the same unique index by a different event.
  if (await refuseIfSuperseded(resumeHolder, s.subscriptionId, s.kind)) return { applied: s.kind, changed: 0 };

  // 🛑 AN ASK ABOUT AN INVOICE THE SUBSCRIPTION HAS MOVED ON FROM IS OVER.
  // `payment_action_required` keys the ask to one invoice id; a subscription
  // now collecting on a DIFFERENT invoice would leave a button pointing at
  // one nobody holds open, and the reminder jobs skip the member while it is
  // set (renewal-reminders.ts). Scoped to "a different invoice", not the
  // status: a 3D Secure renewal can sit open on a subscription Stripe still
  // calls `active`.
  if (s.latestInvoiceId) {
    await db
      .update(memberships)
      .set({ ...CLEAR_PAYMENT_ACTION, updatedAt: new Date() })
      .where(
        and(
          eq(memberships.stripeSubscriptionId, s.subscriptionId),
          isNotNull(memberships.paymentActionRequiredAt),
          or(isNull(memberships.paymentActionInvoiceId), ne(memberships.paymentActionInvoiceId, s.latestInvoiceId)),
        ),
      );
  }

  // 🛑 A STATUS CHANGE IS NOT A PAYMENT. `customer.subscription.updated`
  // without `cancel_at_period_end` lands here whatever it was about (a price
  // change, a quantity, a Dashboard edit, a dunning transition). Setting
  // `active` unconditionally would revive a lapsed membership on a `past_due`
  // subscription collecting nothing, reopening the directory, the journal and
  // the members-only archive. Stripe's own status decides.
  //
  // A MISSING status makes no claim (every real Subscription carries one; this
  // is the hand-built-event case) and re-activates.
  const collecting = s.status == null || s.status === "active" || s.status === "trialing";
  // Pending cancel reversed: clear cancelAt — which is true whatever the
  // status says, because `cancel_at_period_end` is off either way.
  const rows = await db
    .update(memberships)
    .set({ ...(collecting ? { status: "active" as const } : {}), cancelAt: null, updatedAt: new Date() })
    .where(eq(memberships.stripeSubscriptionId, s.subscriptionId))
    .returning({ id: memberships.id });
  return { applied: s.kind, changed: rows.length };
}

/** `applySettlement` for a `invoice_no_longer_open` settlement. */
async function applyInvoiceNoLongerOpen(s: Extract<Settlement, { kind: "invoice_no_longer_open" }>): Promise<Applied> {
  // 🛑 THE ONE THING A VOID OR A WRITE-OFF HAS TO UNDO: the ask. No money
  // moved, the status is Stripe's business and `current_period_end` is
  // untouched, but "Confirm your renewal" against an unpayable invoice must
  // go: the member cannot tell it is dead, and the reminder jobs stay silent
  // while it is set.
  //
  // Scoped to the invoice the ask names: a void of another invoice on the
  // same subscription (a proration, a one-off) says nothing about the renewal.
  //
  // No audit entry: nobody's membership status changes, and the void or
  // write-off happened in the Stripe Dashboard, where it is already visible.
  if (!s.invoiceId) return { applied: s.kind, changed: 0 };
  const rows = await db
    .update(memberships)
    .set({ ...CLEAR_PAYMENT_ACTION, updatedAt: new Date() })
    .where(and(eq(memberships.stripeSubscriptionId, s.subscriptionId), eq(memberships.paymentActionInvoiceId, s.invoiceId)))
    .returning({ id: memberships.id });
  return { applied: s.kind, changed: rows.length };
}

/** `applySettlement` for a `payment_failed` settlement. */
async function applyPaymentFailed(s: Extract<Settlement, { kind: "payment_failed" }>): Promise<Applied> {
  // A failed attempt can arrive after the same invoice has been paid. Guard
  // both writes so a replay cannot clear a later invoice's confirmation ask
  // or send a card reminder. A subsequent refund does not undo the payment.
  const unpaid = s.invoiceId
    ? notExists(
        db.select({ id: contributions.id }).from(contributions)
          .where(and(eq(contributions.type, "subscription"), eq(contributions.stripeInvoiceId, s.invoiceId))),
      )
    : undefined;
  // 🛑 A FAILURE SUPERSEDES A CONFIRM-YOUR-RENEWAL ASK, in its own UPDATE
  // because the one below only flags the first failure. Stripe has said the payment FAILED,
  // not that it is waiting, so the link would lead nowhere. Also clear it when a
  // member already flagged failing has a stale link.
  //
  // 🛑 THE TWO EVENTS CAN BOTH FIRE FOR ONE INVOICE, and the last one wins:
  // the member is left either "update your card" or the link that works.
  await db
    .update(memberships)
    .set({ ...CLEAR_PAYMENT_ACTION, updatedAt: new Date() })
    .where(and(eq(memberships.stripeSubscriptionId, s.subscriptionId), unpaid, isNotNull(memberships.paymentActionRequiredAt)));
  // Flag the first failure (Stripe keeps retrying; access continues during the
  // grace window) and email the member to update their card — once per failure
  // run, so re-tried invoices don't re-spam.
  const rows = await db
    .update(memberships)
    .set({ paymentFailedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(memberships.stripeSubscriptionId, s.subscriptionId), unpaid, isNull(memberships.paymentFailedAt)))
    .returning({ memberId: memberships.memberId });
  const hit = rows[0];
  if (hit) await sendCardUpdateReminder(hit.memberId);
  return { applied: s.kind, changed: rows.length };
}

/** `applySettlement` for a `payment_action_required` settlement. */
async function applyPaymentActionRequired(s: Extract<Settlement, { kind: "payment_action_required" }>): Promise<Applied> {
  // 🛑 IDEMPOTENT ON THE INVOICE ID, NOT ON "IS THE FLAG SET". Stripe
  // re-sends this event on every retry that still needs the member, so a
  // null-guard would be right by accident on the second delivery and wrong
  // on next year's renewal — the flag would still be set from a stalled
  // invoice that was later voided, and the new ask would be swallowed. The
  // invoice id is what makes "the same ask" and "a new ask" different
  // things, so it is what the UPDATE compares.
  const rows = await db
    .update(memberships)
    .set({
      paymentActionRequiredAt: new Date(),
      paymentActionInvoiceId: s.invoiceId,
      paymentActionUrl: s.hostedInvoiceUrl,
      // Exclusive with the failure flag — see the schema note. The card
      // works; the issuer is waiting for the member.
      paymentFailedAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(memberships.stripeSubscriptionId, s.subscriptionId),
        // A null stored id can only mean "no ask on record", so it always
        // takes the write. An id that differs is a different invoice.
        s.invoiceId
          ? or(isNull(memberships.paymentActionInvoiceId), ne(memberships.paymentActionInvoiceId, s.invoiceId))
          : isNull(memberships.paymentActionRequiredAt),
      ),
    )
    .returning({ memberId: memberships.memberId });
  const asked = rows[0];
  if (!asked) return { applied: s.kind, changed: 0 };

  // The office's record of it. No actor: a webhook did this (as with
  // `membership.lapsed` and `membership.archived_payment`). `subjectLabel` as
  // well as `subjectId` because `audit_log.subject_id` is `on delete set null`.
  if (asked.memberId) {
    await recordAudit({
      actor: null,
      action: "membership.renewal_needs_confirmation",
      subjectId: asked.memberId,
      subjectLabel: await memberLabel(asked.memberId),
      // 🛑 NO URL IN THE TRAIL. The invoice id names it, and staff reach it
      // through the Stripe Dashboard. `audit_log` is append-only, so a URL
      // written there cannot be taken back.
      detail: { subscriptionId: s.subscriptionId, invoiceId: s.invoiceId },
    });
  }
  await sendRenewalConfirmationAsk(asked.memberId, s.invoiceId, s.hostedInvoiceUrl);
  return { applied: s.kind, changed: rows.length };
}

type ReturnedMoney = Extract<Settlement, { kind: "record_refund" | "record_dispute" }>;

/** `noticeOn` dates the payer's notice, for a refund read after the day; null
 *  sends none. */
async function applyMoneyReturned(s: ReturnedMoney, noticeOn?: Date | null): Promise<Applied> {
  if (s.kind === "record_dispute") {
    // Persist first, even if the Checkout or invoice delivery has not yet
    // linked this payment. The second arrival can then reconcile the pair.
    const outcome = s.outcome === "lost" ? "awaiting_payment" : s.outcome;
    const saved = await db.insert(paymentDisputes).values({
      disputeId: s.disputeId, paymentIntentId: s.paymentIntentId, amountPennies: s.amountPennies, outcome,
    }).onConflictDoUpdate({
      target: paymentDisputes.disputeId,
      set: { outcome, amountPennies: s.amountPennies },
      setWhere: and(eq(paymentDisputes.outcome, "open"), eq(paymentDisputes.paymentIntentId, s.paymentIntentId), ne(paymentDisputes.outcome, outcome)),
    }).returning({ id: paymentDisputes.disputeId });
    if (s.outcome !== "lost") return { applied: s.kind, changed: saved.length };
  }
  const result = await db.transaction((tx) => allocateReturn(tx, s));
  const { changed, refundedNow, refundedRows, harbourOwn, failures, unanswered, confirmed, excess } = result;
  // A refund Stripe never answered for, now known to have gone: the trail
  // says so, as for one it answered.
  for (const c of confirmed) await recordRefundAudit(c.row, c.pennies, s.kind === "record_refund" ? s.refundId : null, { note: "Confirmed by Stripe" });
  if (excess) await recordRefundAudit(excess.row, excess.pennies, s.kind === "record_refund" ? s.refundId : null, {}, "payment.refund_excess");
  // A chargeback is not a refund issued by staff. No refund email or second payment.
  if (s.kind === "record_dispute") return { applied: s.kind, changed };
  // 🛑 THE PAYER HEARS ABOUT A DASHBOARD REFUND, AND ONLY A DASHBOARD ONE.
  // Stripe's own refund email is off, so without this a refund the office
  // issued for anything but a cancellation reaches nobody. Harbour's own
  // refunds arrive already carried (above) and stop there, as does a row
  // with `refunded_at` and no amount (an older Harbour claim); the
  // cancellation email has already said what happened to the money. Read off
  // `sharing`, before this settlement's writes. Keyed on the refund id, which
  // the event's charge no longer carries, else the running total, which a
  // replay repeats and a second partial changes. A failed refund lets a total
  // come round again, so the refunds that failed are counted into the key.
  // And whoever was told their refund was not confirmed is told it went.
  const dashboard = harbourOwn ? 0 : refundedNow;
  const tell = dashboard + unanswered.pennies;
  if (changed > 0 && tell > 0 && noticeOn !== null) {
    try {
      const { payerOf, sendRefundNotice } = await import("./payment-emails.js");
      const rows = [...unanswered.rows, ...(dashboard > 0 ? refundedRows : [])];
      const payer = await payerOf(rows);
      if (payer) await sendRefundNotice({ memberId: payer, refundedPennies: tell, contributionIds: rows, ref: s.refundId ?? `${s.paymentIntentId}:${s.refundedPennies}${failures ? `:${failures}` : ""}`, on: noticeOn?.toISOString() });
    } catch {
      // The ledger is right; the notice is best-effort, like every send here.
    }
  }
  return { applied: s.kind, changed };
}

/** Stripe could not say what is refunded on a charge. The webhook answers 500
 *  and Stripe retries; a return page catches it and the webhook reconciles.
 *  `changed` counts changes already committed before the failed read. */
export class RefundReadFailed extends Error {
  constructor(message: string, readonly changed: number) {
    super(message);
  }
}

/**
 * 🛑 WHAT A DASHBOARD REFUND DID BEFORE THE PAYMENT WAS RECORDED.
 * `charge.refunded` for an intent no row carries yet matches nothing and is
 * answered 200, so it is never redelivered. Run LAST in a settlement, this
 * asks Stripe how much of the charge is refunded NOW and allocates that,
 * which holds in any order of arrival (and is a no-op when the refund event
 * already landed: what a row carries is already accounted for). A short
 * timeout and one retry; a failure throws `RefundReadFailed`.
 */
export async function reconcileRefunds(paymentIntentId: string, changed: number, noticeOn?: Date | null) {
  if (!isStripeConfigured()) return;
  let charge: unknown;
  try {
    const intent = await getStripe().paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] }, { timeout: 5000, maxNetworkRetries: 1 });
    charge = intent.latest_charge;
  } catch (err) {
    throw new RefundReadFailed(`could not read what is refunded on ${paymentIntentId}: ${err instanceof Error ? err.message : String(err)}`, changed);
  }
  if (!charge || typeof charge !== "object") {
    console.warn(`[stripe] ${paymentIntentId} has no expanded charge; its refunds were not read`);
    return;
  }
  const refundedPennies = (charge as { amount_refunded?: number }).amount_refunded;
  if (!refundedPennies || refundedPennies <= 0) return;
  await applyMoneyReturned({ kind: "record_refund", paymentIntentId, refundedPennies, refundId: null }, noticeOn);
}

/** `reconcileRefunds` for a membership invoice's recorded payment. */
async function reconcileInvoiceRefund(invoiceId: string, changed: number) {
  const [row] = await db.select({ intent: contributions.stripePaymentIntentId }).from(contributions)
    .where(and(eq(contributions.type, "subscription"), eq(contributions.stripeInvoiceId, invoiceId))).limit(1);
  if (row?.intent) await reconcileRefunds(row.intent, changed);
}

async function reconcileLosses(paymentIntentId: string) {
  const pending = await db.select().from(paymentDisputes).where(and(
    eq(paymentDisputes.paymentIntentId, paymentIntentId), eq(paymentDisputes.outcome, "awaiting_payment"),
  ));
  for (const loss of pending) {
    await db.transaction((tx) => allocateReturn(tx, { ...loss, kind: "record_dispute", outcome: "lost" }));
  }
}

async function allocateReturn(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], s: ReturnedMoney) {
  const empty = { changed: 0, refundedNow: 0, refundedRows: [] as string[], harbourOwn: false, failures: 0, unanswered: { pennies: 0, rows: [] as string[] }, confirmed: [] as Confirmed[], excess: null as Confirmed | null };
  // Refunds issued outside Harbour (the Stripe dashboard). Stripe sends the
  // running TOTAL refunded on the charge.
  //
  // 🛑 ONE PAYMENT CAN BE SEVERAL LEDGER LINES, SO THE REFUND IS ALLOCATED,
  // NOT BROADCAST. `settle_contribution` stamps one payment intent on the
  // primary contribution AND every companion (a donation added to a booking).
  // Writing the charge total to every matching row would count a refund once
  // per row, understating net income (services/reports.ts), and a partial
  // refund of the gift would stamp `refunded_at` on the booking, the claim
  // `refundContribution` reads, so the attendee's later refund would never be
  // paid.
  const sharing = await tx
    .select({ id: contributions.id, memberId: contributions.memberId, type: contributions.type, amountPennies: contributions.amountPennies, refundAmountPennies: contributions.refundAmountPennies, refundedAt: contributions.refundedAt, status: contributions.status, refundNote: contributions.refundNote, metadata: contributions.metadata })
    .from(contributions)
    .where(eq(contributions.stripePaymentIntentId, s.paymentIntentId))
    .orderBy(contributions.id)
    .for("update");
  if (!sharing.length) return empty;
  if (s.kind === "record_dispute") {
    // Claim the loss and allocate it atomically. Two deliveries cannot
    // deduct it twice, even if they came from different event types.
    const [claimed] = await tx.update(paymentDisputes).set({ outcome: "lost" }).where(and(
      eq(paymentDisputes.disputeId, s.disputeId), eq(paymentDisputes.paymentIntentId, s.paymentIntentId),
      eq(paymentDisputes.outcome, "awaiting_payment"),
    )).returning({ amount: paymentDisputes.amountPennies });
    if (!claimed) return empty;
    s = { ...s, amountPennies: claimed.amount };
  }

  // 🛑 WHAT A ROW ALREADY CARRIES IS ALREADY ACCOUNTED FOR; only the part of
  // the charge's running total that no row carries yet is new. That makes
  // this idempotent (a redelivery finds nothing new, preserving the first
  // delivery's `refunded_at`) and safe alongside Harbour's own refunds:
  // `refundContribution` writes its amount on the row BEFORE calling Stripe,
  // so the event that follows spreads none of it over the gift beside it. A
  // second dashboard partial still lands: its increase is new.
  const carried = (r: (typeof sharing)[number]) => r.refundAmountPennies ?? 0;
  const room = (r: (typeof sharing)[number]) => r.amountPennies - carried(r);
  // A lost dispute is an incremental debit. Stripe's dashboard refund
  // total excludes chargebacks, whereas our ledger already includes them.
  let unattributed: number;
  let finished = { changed: 0, unanswered: empty.unanswered, confirmed: empty.confirmed };
  if (s.kind === "record_dispute") {
    unattributed = s.amountPennies;
  } else {
    const lost = await tx.select({ amount: paymentDisputes.amountPennies }).from(paymentDisputes)
      .where(and(eq(paymentDisputes.paymentIntentId, s.paymentIntentId), eq(paymentDisputes.outcome, "lost")));
    // A total sent before a refund failed still counts it, so ask again.
    let total = s.refundedPennies;
    if (sharing.some((r) => r.metadata?.refundFailed !== undefined)) {
      try {
        total = await liveRefundedPennies(s.paymentIntentId);
      } catch (err) {
        throw new RefundReadFailed(`could not read the refunds on ${s.paymentIntentId}: ${err instanceof Error ? err.message : String(err)}`, 0);
      }
    }
    // What staff settled another way is on the rows and never in Stripe.
    unattributed = total + lost.reduce((sum, r) => sum + r.amount, 0) - sharing.reduce((a, r) => a + carried(r) - Number(r.metadata?.refundElsewhere ?? 0), 0);
    // Stripe's total covers every claim on these rows, so each is confirmed:
    // finish what Harbour's own refund could not (no answer from Stripe, or a
    // write that failed after it).
    if (unattributed >= 0) finished = await confirmClaims(tx, sharing, s.refundId);
  }
  // How many refunds on this payment have failed: part of the notice's key.
  const failures = sharing.reduce((a, r) => a + Object.keys((r.metadata?.refundFailed as object | undefined) ?? {}).length, 0);
  const pool = sharing.filter((r) => room(r) > 0);
  const poolRoom = pool.reduce((a, r) => a + room(r), 0);
  // 🛑 MORE GONE THROUGH STRIPE THAN THE ROWS HAVE ROOM FOR IS NEVER SILENT:
  // most likely it was also returned another way (refund-settle.ts).
  const excess = s.kind === "record_refund" ? await noteExcess(tx, sharing, unattributed - Math.max(0, poolRoom)) : null;
  if (!pool.length || poolRoom <= 0 || unattributed <= 0) return { ...empty, ...finished, failures, excess };
  const spread = Math.min(unattributed, poolRoom);

  // PRO-RATA: a charge-level refund says how much went back, never which of
  // our rows it came off. Spreading it over what each row has left makes no
  // claim it cannot support, and a partial covers no row in full, so it marks
  // nothing `refunded` and claims nobody's `refunded_at`. The rounding
  // remainder goes to the row with most left (id as the tie-break) so the
  // pennies add up to what Stripe returned.
  const shares = new Map(pool.map((r) => [r.id, Math.floor((spread * room(r)) / poolRoom)]));
  const biggest = [...pool].sort((a, b) => room(b) - room(a) || a.id.localeCompare(b.id))[0]!;
  shares.set(biggest.id, shares.get(biggest.id)! + (spread - [...shares.values()].reduce((a, v) => a + v, 0)));

  let changed = finished.changed;
  let refundedNow = 0;
  const refundedRows: string[] = [];
  for (const r of pool) {
    // Capped at what the row has left: a row can never be refunded more than
    // it took, whatever arithmetic upstream produced.
    const add = Math.min(shares.get(r.id) ?? 0, room(r));
    if (add <= 0) continue;
    const total = carried(r) + add;
    const full = total >= r.amountPennies;
    await tx
      .update(contributions)
      .set({
        // Only a row covered IN FULL is a refunded row. A partial keeps
        // `succeeded` — which is honest, and costs the reports nothing,
        // because gross counts `succeeded` and `refunded` alike and nets off
        // `refund_amount_pennies` either way.
        ...(full ? { status: "refunded" as const, refundedAt: sql`coalesce(${contributions.refundedAt}, now())` } : {}),
        refundAmountPennies: total,
        // Made outside Harbour, so it counts against what is owed. A note with
        // no figure goes only with the row covered in full.
        ...(s.kind === "record_refund" ? { ...(s.refundId ? { stripeRefundId: s.refundId } : {}), ...owedAfter(r.metadata, add, full) } : {}),
      })
      .where(eq(contributions.id, r.id));
    changed += 1;
    refundedNow += add;
    refundedRows.push(r.id);
  }

  return { changed, refundedNow, refundedRows, failures, harbourOwn: pool.some((r) => r.refundedAt != null), unanswered: finished.unanswered, confirmed: finished.confirmed, excess };
}

/** `metadata.refundExcess`, on the row settled by hand, else the first. Said
 *  once for each figure. */
async function noteExcess(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  rows: (Confirmed["row"] & { metadata: Record<string, unknown> | null })[],
  pennies: number,
): Promise<Confirmed | null> {
  const row = rows.find((r) => r.metadata?.refundSettledByHand !== undefined) ?? rows[0]!;
  // An imported order's fee has no row here, so its refund has no room either.
  if (row.metadata?.wpOrderId !== undefined && row.metadata.refundSettledByHand === undefined) return null;
  if (pennies <= 0 || Number(row.metadata?.refundExcess ?? 0) === pennies) return null;
  await tx
    .update(contributions)
    .set({ metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || jsonb_build_object('refundExcess', ${pennies}::int)` })
    .where(eq(contributions.id, row.id));
  return { row, pennies };
}

/** The "refund owed" columns once a refund made outside Harbour took `add` off a row. */
function owedAfter(metadata: Record<string, unknown> | null, add: number, full: boolean) {
  const owed = metadata?.refundOwed;
  if (!full && typeof owed !== "number") return {};
  const left = full ? 0 : (owed as number) - add;
  if (left > 0) return { metadata: sql`${contributions.metadata} || jsonb_build_object('refundOwed', ${left}::int)` };
  return {
    refundNote: full ? null : sql`case when ${contributions.metadata}->'refundUnconfirmed' is null then null else ${UNCONFIRMED_REFUND_NOTE} end`,
    metadata: sql`${contributions.metadata} - 'refundOwed'`,
  };
}

type Confirmed = { row: { id: string; memberId: string | null; type: string; amountPennies: number }; pennies: number };

/** Rows whose claimed refund Stripe's total now covers: a row covered in full
 *  reads refunded and owes nothing; a part drops only its "unconfirmed".
 *  `unanswered` is what Stripe never answered for, which the payer is told of
 *  now. A refund only still in flight is not: its own cancellation says it. */
async function confirmClaims(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  rows: { id: string; memberId: string | null; type: string; amountPennies: number; refundAmountPennies: number | null; status: string; refundNote: string | null; metadata: Record<string, unknown> | null }[],
  refundId: string | null,
) {
  const done = { changed: 0, unanswered: { pennies: 0, rows: [] as string[] }, confirmed: [] as Confirmed[] };
  for (const r of rows) {
    // A pending refund is in Stripe's total and has not moved: `refund.updated`
    // or `refund.failed` finishes it (`settleRefund`).
    if (r.metadata?.refundPending !== undefined) continue;
    const full = r.status === "succeeded" && r.amountPennies > 0 && (r.refundAmountPennies ?? 0) >= r.amountPennies;
    const unconfirmed = r.metadata?.refundUnconfirmed !== undefined;
    if (!full && !unconfirmed) continue;
    const spent = [...(unconfirmed ? ["refundUnconfirmed", "refundUnanswered", "refundLogged"] : []), ...(full ? ["refundOwed"] : [])];
    await tx
      .update(contributions)
      .set({
        ...(full ? { status: "refunded" as const, refundedAt: sql`coalesce(${contributions.refundedAt}, now())`, refundNote: null } : r.refundNote === UNCONFIRMED_REFUND_NOTE ? { refundNote: null } : {}),
        ...(spent.length ? { metadata: sql`${contributions.metadata} - array[${sql.join(spent.map((k) => sql`${k}`), sql`, `)}]::text[]` } : {}),
        ...(refundId ? { stripeRefundId: sql`coalesce(${contributions.stripeRefundId}, ${refundId}::text)` } : {}),
      })
      .where(eq(contributions.id, r.id));
    done.changed += 1;
    const owedNews = Number(r.metadata?.refundUnanswered ?? 0);
    if (owedNews > 0) {
      done.unanswered.pennies += owedNews;
      done.unanswered.rows.push(r.id);
    }
    const unlogged = owedNews - Number(r.metadata?.refundLogged ?? 0);
    if (unlogged > 0) done.confirmed.push({ row: r, pennies: unlogged });
  }
  return done;
}

/** `applySettlement` for a `record_card` settlement. */
async function applyRecordCard(s: Extract<Settlement, { kind: "record_card" }>): Promise<Applied> {
  // The customer is the only handle the event carries.
  //
  // 🛑 A MISS IS THE ORDINARY CASE, NOT AN ERROR. `createCardSetupCheckout`
  // mints a fresh Customer per attempt, so a migrated member's FIRST card
  // attaches to a customer not yet stamped on them; this finds nobody, and
  // `start_autorenewal` then stamps the customer and writes the card from the
  // SetupIntent. The same silence keeps an abandoned two-tab customer's card
  // off the row.
  const [holder] = await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.stripeCustomerId, s.customerId), isNull(members.deletedAt)))
    .limit(1);
  if (!holder) return { applied: s.kind, changed: 0 };

  // `currentMembershipFirst`, the order `ownBillableMembership`,
  // `ownCardPrompt` and `start_autorenewal` use, so the card lands on the row
  // the account page draws.
  //
  // An archived member is not filtered out: their mandate is cancelled at
  // archive, so the write is inert, and `refuseIfArchived` would file a
  // payment alarm about a card, which is not a payment.
  const [ms] = await db
    .select({ id: memberships.id, sub: memberships.stripeSubscriptionId })
    .from(memberships)
    .where(eq(memberships.memberId, holder.id))
    .orderBy(currentMembershipFirst())
    .limit(1);
  if (!ms) return { applied: s.kind, changed: 0 };

  // 🛑 ONLY THE CARD THAT ACTUALLY COLLECTS. Both events fire for methods the
  // Society does not bill: `attached` for a second, non-default card, and
  // `automatically_updated` for a reissued card that can arrive AFTER the
  // member has replaced it, overwriting the new card with the old. The
  // account page would name a card the member does not recognise and the
  // expiring-card notice would count down the wrong date.
  //
  // The subscription's `default_payment_method` is what Stripe will charge,
  // so it decides, and only where there IS a subscription: a migrated
  // member's first card is attached before anything collects on it (the
  // setup-mode flow), and refusing it would leave their account page blank.
  if (s.paymentMethodId && ms.sub) {
    const isDefault = await isSubscriptionDefaultCard(ms.sub, s.paymentMethodId);
    if (!isDefault) return { applied: s.kind, changed: 0 };
  }

  const rows = await db
    .update(memberships)
    .set({ cardBrand: s.brand, cardLast4: s.last4, cardExpMonth: s.expMonth, cardExpYear: s.expYear, updatedAt: new Date() })
    .where(eq(memberships.id, ms.id))
    .returning({ id: memberships.id });
  return { applied: s.kind, changed: rows.length };
}

/** `applySettlement` for a `release_expired_booking` settlement. */
async function applyReleaseExpiredBooking(s: Extract<Settlement, { kind: "release_expired_booking" }>): Promise<Applied> {
  // Imported on demand: the release lives with the sweep that shares it, and
  // that module imports this one.
  const { releaseExpiredBooking } = await import("./event-seat-hold.js");
  return { applied: s.kind, changed: await releaseExpiredBooking(s.contributionIds, { sessionId: s.sessionId, via: "webhook" }) };
}


/**
 * 🛑 A MEMBERSHIP PAYMENT IS A LEDGER ROW, AS EVERY OTHER PAYMENT IS: one
 * `subscription` contribution per paid invoice. A join's first invoice, a
 * "Renew now", every automatic renewal and a 3D Secure renewal paid later on
 * Stripe's page all reach Harbour as `invoice.payment_succeeded`, and Payments,
 * the Sales report and a person's Payments total read only this ledger.
 *
 * Written whether or not `renew_membership` then refuses the membership (an
 * archived person, a superseded mandate): those refusals file an audit entry so
 * the office can refund, and the refund nets off this row. A £0 invoice (a free
 * first year, a card saved ahead of the renewal date) took nothing and writes
 * nothing.
 *
 * The invoice id is the once-only key, held by a partial unique index, so a
 * redelivery or a first invoice racing its Checkout Session writes one row.
 *
 * Whose it is: the membership row carrying the subscription, else the
 * invoice's own metadata or customer (`memberForInvoice`). Neither found is a
 * subscription Harbour did not create, and its money is still recorded.
 */
async function recordMembershipPayment(s: Extract<Settlement, { kind: "renew_membership" }>, holder: string | null): Promise<void> {
  if (!s.invoiceId || !s.amountPaidPennies || s.amountPaidPennies <= 0) return;
  const [recorded] = await db
    .select({ intent: contributions.stripePaymentIntentId })
    .from(contributions)
    .where(and(eq(contributions.type, "subscription"), eq(contributions.stripeInvoiceId, s.invoiceId)))
    .limit(1);
  if (recorded) {
    // 🛑 A ROW RECORDED WITH NO PAYMENT INTENT (Stripe was unreachable when it
    // was first written) is backfilled on any later delivery; without it a
    // refund of the payment has nothing to match.
    const intent = recorded.intent ?? (await invoicePaymentIntent(s.invoiceId));
    if (intent && !recorded.intent) {
      await db.update(contributions).set({ stripePaymentIntentId: intent })
        .where(and(eq(contributions.type, "subscription"), eq(contributions.stripeInvoiceId, s.invoiceId), isNull(contributions.stripePaymentIntentId)));
    }
    if (intent) await reconcileLosses(intent);
    return;
  }
  const intent = await invoicePaymentIntent(s.invoiceId);
  const memberId = holder ?? (await memberForInvoice(s.subscriptionMemberId ?? null, s.customerId ?? null));
  await db
    .insert(contributions)
    .values({
      memberId,
      type: "subscription",
      amountPennies: s.amountPaidPennies,
      status: "succeeded",
      source: "stripe",
      stripeInvoiceId: s.invoiceId,
      stripePaymentIntentId: intent,
      metadata: { subscriptionId: s.subscriptionId },
      createdAt: s.paidAt ?? s.occurredAt ?? new Date(),
    })
    .onConflictDoNothing({ target: contributions.stripeInvoiceId, where: sql`type = 'subscription' and stripe_invoice_id is not null` });
  if (intent) await reconcileLosses(intent);
}

/**
 * Which member an unmatched invoice belongs to — its subscription's metadata
 * first, the Stripe customer second.
 *
 * 🛑 BOTH ANSWERS ARE CHECKED AGAINST THE REGISTER. The metadata id is a string
 * off an event payload: a non-UUID makes Postgres throw on the comparison, and
 * a UUID naming nobody would violate the foreign key in `activate_membership`'s
 * INSERT; either 500s the webhook, and Stripe retries for three days an event
 * that can never settle.
 */
async function memberForInvoice(memberIdFromMetadata: string | null, customerId: string | null, followMerge = true): Promise<string | null> {
  // An invoice cannot grant a membership through its customer when it names
  // an erased or merged-away member. Customer fallback is for absent metadata.
  if (memberIdFromMetadata) {
    const named = UUID_RE.test(memberIdFromMetadata)
      ? await liveMemberOrMergedInto(eq(members.id, memberIdFromMetadata), followMerge)
      : null;
    return named;
  }
  if (!customerId) return null;
  return liveMemberOrMergedInto(eq(members.stripeCustomerId, customerId), followMerge);
}

/**
 * The live record a lookup lands on: itself, or, when it was merged away, the
 * record it was merged into (`merged_into_id`, followed down a chain), so a
 * Stripe event on a merged record's customer or subscription reaches the person.
 */
async function liveMemberOrMergedInto(where: SQL, followMerge: boolean): Promise<string | null> {
  const rows = await db.select({ id: members.id, deletedAt: members.deletedAt, mergedIntoId: members.mergedIntoId }).from(members).where(where);
  const live = rows.find((r) => !r.deletedAt);
  if (live) return live.id;
  if (!followMerge) return null;
  let next = rows.find((r) => r.mergedIntoId)?.mergedIntoId ?? null;
  for (let hops = 0; next && hops < 10; hops++) {
    const [m] = await db.select({ id: members.id, deletedAt: members.deletedAt, mergedIntoId: members.mergedIntoId }).from(members).where(eq(members.id, next)).limit(1);
    if (!m) return null;
    if (!m.deletedAt) return m.id;
    next = m.mergedIntoId;
  }
  return null;
}

/**
 * Is this payment method the one the subscription will actually be charged on?
 *
 * A subscription with no `default_payment_method` of its own falls back to the
 * CUSTOMER's `invoice_settings.default_payment_method` — Stripe's documented
 * order, and the one `start_autorenewal` writes to — so both are checked before
 * an answer is given. Unreachable Stripe answers `true`: this guard exists to
 * stop a superseded card overwriting a current one, and a network fault is not
 * evidence either way. Refusing then would drop the ordinary portal card change,
 * which is the case the whole event was subscribed for.
 */
async function isSubscriptionDefaultCard(subscriptionId: string, paymentMethodId: string): Promise<boolean> {
  if (!isStripeConfigured()) return true;
  try {
    const sub = await getStripe().subscriptions.retrieve(subscriptionId);
    const onSub = idOf((sub as unknown as { default_payment_method?: unknown }).default_payment_method);
    if (onSub) return onSub === paymentMethodId;
    const customerId = idOf((sub as unknown as { customer?: unknown }).customer);
    if (!customerId) return true;
    const customer = await getStripe().customers.retrieve(customerId);
    if ((customer as unknown as { deleted?: boolean }).deleted) return true;
    const onCustomer = idOf((customer as unknown as { invoice_settings?: { default_payment_method?: unknown } }).invoice_settings?.default_payment_method);
    return onCustomer ? onCustomer === paymentMethodId : true;
  } catch {
    return true;
  }
}

/**
 * Finish an activation from the subscription itself: the renewal date, the
 * card, and the receipt for a first invoice that is already paid.
 *
 * 🛑 `activate_membership` CANNOT RELY ON `invoice.payment_succeeded` FOR
 * THESE. That event may arrive before this one, or be refused on a rejoin
 * (only the session can un-archive), leaving an ACTIVE membership with an old
 * renewal date, no card and no receipt.
 *
 * BEST-EFFORT: the invoice event remains the primary authority for all three,
 * and settles correctly in either order. A Stripe hiccup here must not fail a
 * settlement that has already recorded somebody's membership.
 */
async function completeActivation(subscriptionId: string, memberId: string | null): Promise<void> {
  if (!isStripeConfigured()) return;
  try {
    const sub = await getStripe().subscriptions.retrieve(subscriptionId, { expand: ["default_payment_method", "latest_invoice"] });
    const periodEnd = subscriptionPeriodEnd(sub);
    const pm = sub.default_payment_method;
    const card = pm && typeof pm === "object" ? pm.card : null;
    const patch = {
      ...(periodEnd ? { currentPeriodEnd: periodEnd } : {}),
      ...(card ? { cardBrand: card.brand, cardLast4: card.last4, cardExpMonth: card.exp_month, cardExpYear: card.exp_year } : {}),
    };
    if (Object.keys(patch).length > 0) {
      await db.update(memberships).set({ ...patch, updatedAt: new Date() }).where(eq(memberships.stripeSubscriptionId, subscriptionId));
    }

    // 🛑 THE SAME RULE `renew_membership` APPLIES: a FIRST invoice gets a
    // receipt only where the Society has recorded a membership run for this
    // person before (a migrated member pressing "Renew now"); a first-timer's
    // money is acknowledged by the welcome. Keyed on the invoice id, so
    // whichever of this and the invoice event runs first sends it
    // (`sendMembershipRenewalReceipt`).
    const inv = sub.latest_invoice;
    if (!memberId || !inv || typeof inv !== "object") return;
    const paid = (inv as unknown as { status?: unknown }).status === "paid";
    const firstInvoice = asString((inv as unknown as { billing_reason?: unknown }).billing_reason) === "subscription_create";
    if (!paid || !firstInvoice) return;
    if (!(await hasEarlierMembershipRun(memberId))) return;
    const amountPaid = typeof (inv as unknown as { amount_paid?: unknown }).amount_paid === "number" ? (inv as unknown as { amount_paid: number }).amount_paid : null;
    await sendMembershipRenewalReceipt(subscriptionId, asString(inv.id), periodEnd, amountPaid);
  } catch {
    // See the note above: the invoice event is the primary authority for all of
    // this, and a settlement that has recorded a membership must not fail here.
  }
}

/** Read the subscription's default card (brand, last 4 and expiry) from Stripe and
 *  store it on the membership — the dashboard's payment line, and the expiry the
 *  card-expiring notice reads. No-op when Stripe is dormant or the card can't be
 *  read — never blocks settlement. */
async function captureSubscriptionCard(subscriptionId: string): Promise<void> {
  if (!isStripeConfigured()) return;
  try {
    const sub = await getStripe().subscriptions.retrieve(subscriptionId, { expand: ["default_payment_method"] });
    const pm = sub.default_payment_method;
    const card = pm && typeof pm === "object" ? pm.card : null;
    if (!card) return;
    await db
      .update(memberships)
      .set({ cardBrand: card.brand, cardLast4: card.last4, cardExpMonth: card.exp_month, cardExpYear: card.exp_year, updatedAt: new Date() })
      .where(eq(memberships.stripeSubscriptionId, subscriptionId));
  } catch {
    // Card capture is best-effort; a Stripe hiccup must not fail the webhook.
  }
}
