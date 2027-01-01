import { AsyncLocalStorage } from "node:async_hooks";

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { accreditationSubmissions, authCredentials, contributions, eventTickets, events, giftAidDeclarations, journalArticles, journalIssues, memberCommunications, members, passwordResetTokens } from "../db/schema/index.js";
import { contributionLabel } from "../lib/contributions.js";
import { donationFundLabel } from "../lib/donations.js";
import { issueName } from "../lib/issue-name.js";
import { baseUrl } from "../lib/env.js";
import { eventWhen, joinAnd, longDate, pounds } from "../lib/format.js";
import { giftAidPennies } from "../lib/gift-aid.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import { ORG_RECEIPT_LINE } from "../lib/org.js";
import { WELCOME_UNCONFIRMED } from "../lib/welcome-reminders.js";
import { ukcpFeeItem } from "../lib/reaccreditation.js";
import { asRefundPolicy, type RefundPolicy } from "../lib/event-refund.js";
import { stripeCanRefund } from "./events-cancel.js";
import { bookingTerms, editableEmailDef, type SystemEmailKey } from "../lib/system-email-templates.js";
import { loadEventForEmail } from "./event-reminders.js";
import { canSignIn, purchaseRestoreVerdict } from "./member-archive.js";
import { discardPasswordLink, issueRestoreToken, restoreEmail } from "./password-reset.js";
import { clearLimit, consume } from "./rate-limit.js";
import { resolveSystemEmail, sendSystemEmail } from "./system-emails.js";
import { type SendResult, surelyNotSent } from "./email.js";
import { claimEmail, releaseUnconfirmed, settleClaim } from "./email-claim.js";
import { neverChase, tellStaffMissed } from "./refused-email-notice.js";
import { SUPPRESSED_DETAIL } from "./ses.js";

// The three emails that follow money: a booking confirmation, a receipt for a
// gift or a one-off purchase, and a notice when the office refunds something in
// the Stripe Dashboard.
//
// 🛑 THEY EXIST BECAUSE STRIPE'S OWN ARE OFF: every member email is the
// Society's, so the Dashboard's "Successful payments" and "Refunds" emails are
// switched off in both accounts (docs/stripe-go-live.md §4).
//
// Every send here is:
//  - from the settlement that RECORDS the money (`applySettlement` in
//    services/stripe.ts), never from the page that asked for it, so a Checkout
//    that was abandoned or refused produces no email about a payment that did
//    not happen. The one exception is a free place, which is real the moment it
//    is booked and is confirmed from the booking route on the spot;
//  - once per ledger row, however many times the webhook is delivered or the
//    success page is reloaded — see `sendOnce`;
//  - through `sendSystemEmail`, so the office rewords it in Emails → System
//    emails like everything else a member receives;
//  - best-effort. A mail fault never fails a settlement: the money is recorded,
//    the account page shows it, and Stripe's retry re-enters here.
//
// A membership charge is NOT here. `membership-renewed` covers it, sent from the
// invoice event in services/stripe.ts, and that is the shape this file copies.

/** The kinds, keyed on the row that earned the email — the once-only shape
 *  `membership-renewed:<invoice>` uses. The same string is the `external_ref`
 *  the claim below is unique on. */
const bookingKind = (ticketContributionId: string) => `booking-confirmed:${ticketContributionId}`;
const receiptKind = (contributionId: string) => `receipt:${contributionId}`;
const refundKind = (ref: string) => `payment-refunded:${ref}`;
const restoreKind = (contributionId: string) => `restore-link:${contributionId}`;

type Outcome = "sent" | "already_sent" | "not_sent";

/**
 * What a failed send has to be re-tried WITH.
 *
 * Every entry is the public call that produced it, by its ids and nothing else,
 * because each of those functions re-reads the world and is idempotent on the
 * claim. So a retry hours later is the same act as the original, and a retry of
 * something that has since been sent finds the claim and stops.
 */
export type PaymentEmailRetry =
  | { fn: "booking"; ticketContributionId: string; donationContributionId: string | null }
  | { fn: "donation"; contributionId: string }
  | { fn: "purchase"; contributionId: string }
  | { fn: "restore-link"; contributionId: string; paidById?: string }
  | { fn: "refund"; memberId: string; refundedPennies: number; contributionIds: string[]; ref: string; on?: string }
  | { fn: "welcome"; memberId: string }
  | { fn: "renewal-receipt"; subscriptionId: string; invoiceId: string | null; periodEnd: string | null; amountPaidPennies: number | null }
  | { fn: "confirm-renewal"; memberId: string; invoiceId: string | null };

/**
 * 🛑 A SEND THAT CERTAINLY DID NOT LEAVE IS RE-TRIED BY A JOB. Its claim below
 * is deleted, but the next delivery never comes: the webhook has already
 * answered 200, and a concurrent caller has been told `already_sent`. So one
 * SES timeout would lose the buyer's only receipt.
 *
 * A job, rather than failing the settlement: the money is recorded, and 500ing
 * the webhook over a mail fault risks Stripe disabling the endpoint during the
 * very outage the retries exist for.
 *
 * One SES did not answer for (`surelyNotSent` is false) keeps its claim until
 * the job runs the whole send again.
 *
 * 🛑 NEVER FOR A LISTED ADDRESS. The do-not-email list will refuse it again, so
 * staff are told instead. Every other failure is retried, an SES refusal
 * included: a bad key or paused sending is put right within minutes. `not_configured` is the beta's ordinary state (email
 * dormant until the SES keys are set), and queueing it would fill the queue with
 * sends that cannot happen; the claim is released and the next real delivery
 * tries again.
 *
 * 🛑 THE JOB NEVER QUEUES ANOTHER JOB. A send that fails inside one throws, so
 * pg-boss retries that job and its `retryLimit` is the end of it.
 */
type Attempt = { lastAttempt: boolean };
const inRetryJob = new AsyncLocalStorage<Attempt>();

async function afterFailedSend(args: { memberId: string; kind: string; retry?: PaymentEmailRetry }, subject: string, result: Extract<SendResult, { ok: false }>): Promise<void> {
  if (result.reason !== "error") return;
  const listed = result.detail === SUPPRESSED_DETAIL;
  const job = inRetryJob.getStore();
  if (!listed) {
    if (job && !job.lastAttempt) throw new Error(`payment email ${args.kind}: ${result.detail ?? "send failed"}`);
    if (!job) {
      if (!args.retry) return;
      try {
        const { enqueuePaymentEmailRetry } = await import("./jobs.js");
        await enqueuePaymentEmailRetry(args.retry);
      } catch {
        // The queue being unreachable must not fail a settlement either. The claim
        // is released whatever happens here, so a later delivery still re-sends.
      }
      return;
    }
  }
  if (listed || surelyNotSent(result)) await tellStaffUnsent(args.memberId, args.kind, subject, listed ? "their address is on the do-not-email list" : "every attempt to send it failed");
  else await tellStaffMissed("unconfirmed", { one: "A payment email is not confirmed as sent", many: "Payment emails are not confirmed as sent" }, [{ memberId: args.memberId, subject, once: args.kind }]);
  // The job's last attempt fails too, so monitoring counts it: the notice above
  // goes by the same email service and may not arrive.
  if (job && !listed) throw new Error(`payment email ${args.kind}: ${result.detail ?? "send failed"}`);
}

/** Once per email: the success page and Stripe's redelivery both ask. */
async function tellStaffUnsent(memberId: string, kind: string, subject: string, why: string): Promise<void> {
  try {
    if (!(await consume(`payment-email-unsent:${memberId}:${kind}`, 1, 2 * 24 * 60 * 60))) return;
    const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, memberId)).limit(1);
    const { noticeText, sendStaffNotice } = await import("./staff-change-notice.js");
    const name = noticeText(m ? nameOf(m) : "") || "a member";
    await sendStaffNotice({ headline: "A payment email couldn’t be sent", what: `“${subject}” couldn’t be emailed to ${name}: ${why}.`, at: new Date() });
  } catch (e) {
    console.error(`[payment-emails] staff not told of an unsent email (${e instanceof Error ? e.message : String(e)})`);
  }
}

/** The job body: re-run the send that failed. Exported for the runner and for
 *  the tests — the queue itself is a no-op under vitest (services/jobs.ts).
 *  Throws while the send still fails, the last attempt included. */
export async function runPaymentEmailRetry(retry: PaymentEmailRetry, attempt: Attempt = { lastAttempt: false }): Promise<Outcome> {
  return inRetryJob.run(attempt, () => resend(retry));
}

async function resend(retry: PaymentEmailRetry): Promise<Outcome> {
  switch (retry.fn) {
    case "booking":
      return sendBookingConfirmation(retry.ticketContributionId, retry.donationContributionId);
    case "donation":
      return sendDonationReceipt(retry.contributionId);
    case "purchase":
      return sendPurchaseReceipt(retry.contributionId);
    case "restore-link":
      return sendRestoreLink(retry.contributionId, retry.paidById);
    case "welcome":
    case "renewal-receipt":
    case "confirm-renewal": {
      const settlement = await import("./stripe-settlement-emails.js");
      const job = inRetryJob.getStore() ?? { lastAttempt: false };
      if (retry.fn === "welcome") await settlement.sendMembershipWelcome(retry.memberId, job);
      else if (retry.fn === "confirm-renewal") await settlement.sendRenewalConfirmationAsk(retry.memberId, retry.invoiceId, null, job);
      else await settlement.sendMembershipRenewalReceipt(retry.subscriptionId, retry.invoiceId, retry.periodEnd ? new Date(retry.periodEnd) : null, retry.amountPaidPennies, job);
      return "sent";
    }
    case "refund":
      return sendRefundNotice({ memberId: retry.memberId, refundedPennies: retry.refundedPennies, contributionIds: retry.contributionIds, ref: retry.ref, on: retry.on });
  }
}

/**
 * Send a system email ONCE per (member, kind), whoever asks and however often.
 *
 * 🛑 THE CLAIM COMES BEFORE THE SEND. A one-off payment is settled from two
 * places at once (the success page's `claimCheckoutSession` and the webhook),
 * and a check-then-send in each would let both send. So the log row is written
 * first, as the claim (services/email-claim.ts); the loser of the race gets no
 * row back and stops. A send that certainly did not leave gives the claim back.
 * One SES did not answer for keeps it, and only the queued copy of that message
 * may send it again.
 *
 * `retry` is what a failure is re-tried with (see `afterFailedSend`).
 */
async function sendOnce(args: { memberId: string; to: string; key: SystemEmailKey; kind: string; vars: Record<string, string>; ctaUrl?: string | null; retry?: PaymentEmailRetry; kept?: (text: string) => string; /** Called when the person may hold this message: it went, or SES did not answer. */ mayHaveLeft?: () => void }): Promise<Outcome> {
  const unsent = (e: unknown): Extract<SendResult, { ok: false }> => ({ ok: false, reason: "error", cause: "throttled", detail: e instanceof Error ? e.message : String(e) });
  // Until the subject is known, a notice names the email as System emails does.
  let subject = editableEmailDef(args.key)!.name;
  let claim: string | null;
  try {
    if (inRetryJob.getStore()) await releaseUnconfirmed(args.memberId, args.kind);
    ({ subject } = await resolveSystemEmail(args.key, { vars: args.vars, ctaUrl: args.ctaUrl }));
    claim = await claimEmail({ memberId: args.memberId, kind: args.kind, subject, externalRef: args.kind });
  } catch (e) {
    await afterFailedSend(args, subject, unsent(e));
    return "not_sent";
  }
  if (!claim) return "already_sent";
  let answer;
  try {
    answer = await sendSystemEmail(args.key, args.to, { vars: args.vars, ctaUrl: args.ctaUrl });
  } catch (e) {
    // Nothing reached SES: the claim goes back and the whole send runs again.
    await db.delete(memberCommunications).where(eq(memberCommunications.id, claim));
    await afterFailedSend(args, subject, unsent(e));
    return "not_sent";
  }
  const { result, text } = answer;
  if (result.ok ? result.withheld !== true : !surelyNotSent(result)) args.mayHaveLeft?.();
  // One SES did not answer for keeps its claim until the job runs it again.
  if (!result.ok && !surelyNotSent(result)) {
    await afterFailedSend(args, subject, result);
    return "not_sent";
  }
  // 🛑 THE CLAIM IS RELEASED FIRST, THEN THE RETRY IS QUEUED, and that order is
  // the whole of it: the job re-enters here and would find its own claim if the
  // row were still standing.
  await settleClaim(claim, result, args.kept ? args.kept(text) : text);
  if (result.ok) return "sent";
  await afterFailedSend(args, subject, result);
  return "not_sent";
}

/** A retry that stops because its email is no longer true. */
async function noLongerTrue(memberId: string, kind: string): Promise<Outcome> {
  if (inRetryJob.getStore()) await neverChase(memberId, kind);
  return "not_sent";
}

/** Who the email goes to: the member's own address. A guest has one by the time
 *  any of this runs — `settle_contribution` materialises them from the address
 *  Stripe collected before it reaches the receipt, and a booking makes its
 *  person at the point of booking. */
async function recipient(memberId: string): Promise<{ email: string; firstName: string } | null> {
  const [m] = await db.select({ email: members.email, first: members.firstName }).from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt))).limit(1);
  return m?.email ? { email: m.email, firstName: m.first } : null;
}

/** Whether this person has a login to see their own account with: a
 *  credential, on a record that is not archived (`canSignIn`). */
async function canSignInToAccount(memberId: string): Promise<boolean> {
  const [m] = await db
    .select({ filingState: members.filingState, credential: authCredentials.id })
    .from(members)
    .leftJoin(authCredentials, eq(authCredentials.memberId, members.id))
    .where(eq(members.id, memberId))
    .limit(1);
  return !!m?.credential && canSignIn(m);
}

const str = (meta: Record<string, unknown> | null, key: string): string | null => {
  const v = meta?.[key];
  return typeof v === "string" ? v : null;
};

/**
 * What a ledger row was FOR, as the noun phrase a receipt or a refund names it
 * by: "Booking for <event>", "Gift to the <bursary> Fund", "Journal
 * article: <title>". Read from the thing itself, never from the row's amount or
 * type label alone, because "Event ticket · £45" is what the admin ledger says
 * and a person reading their own receipt wants the event's name.
 */
export async function describeContribution(c: { type: string; metadata: Record<string, unknown> | null }): Promise<string> {
  switch (c.type) {
    case "event_ticket": {
      const eventId = str(c.metadata, "eventId");
      const [ev] = eventId && UUID_RE.test(eventId) ? await db.select({ title: events.title }).from(events).where(eq(events.id, eventId)).limit(1) : [];
      if (c.metadata?.recording === true) return ev ? `Recording of ${ev.title}` : "Event recording";
      return ev ? `Booking for ${ev.title}` : "Event booking";
    }
    case "donation":
      return `Gift to the ${donationFundLabel(str(c.metadata, "fund") ?? "general")}`;
    case "article_purchase": {
      const articleId = str(c.metadata, "articleId");
      const [a] = articleId && UUID_RE.test(articleId) ? await db.select({ title: journalArticles.title }).from(journalArticles).where(eq(journalArticles.id, articleId)).limit(1) : [];
      return a ? `Journal article: ${a.title}` : "Journal article";
    }
    case "issue_purchase": {
      const issueId = str(c.metadata, "issueId");
      const [i] = issueId && UUID_RE.test(issueId) ? await db.select({ volume: journalIssues.volume, number: journalIssues.number }).from(journalIssues).where(eq(journalIssues.id, issueId)).limit(1) : [];
      return i && i.volume != null ? `Journal issue: ${issueName(i)}` : "Journal issue";
    }
    case "registration_fee": {
      const submissionId = str(c.metadata, "submissionId");
      const [s] = submissionId && UUID_RE.test(submissionId) ? await db.select({ year: accreditationSubmissions.year, round: accreditationSubmissions.round, kind: accreditationSubmissions.kind }).from(accreditationSubmissions).where(eq(accreditationSubmissions.id, submissionId)).limit(1) : [];
      return s ? ukcpFeeItem(s.kind, s.year, s.round) : "UKCP registration fee";
    }
    case "subscription":
      return "Membership";
    default:
      return contributionLabel(c.type);
  }
}

/** The event's refund policy, for the confirmation's terms. */
async function refundPolicyOf(eventId: string): Promise<RefundPolicy> {
  const [row] = await db.select({ policy: events.refundPolicy }).from(events).where(eq(events.id, eventId)).limit(1);
  return asRefundPolicy(row?.policy);
}

/** The gift riding a booking, for the confirmation's "Paid" line. */
async function giftOn(donationContributionId: string): Promise<{ amountPennies: number; giftAid: boolean } | null> {
  const [d] = await db
    .select({ amountPennies: contributions.amountPennies, status: contributions.status, type: contributions.type })
    .from(contributions)
    .where(eq(contributions.id, donationContributionId))
    .limit(1);
  if (!d || d.type !== "donation" || d.status !== "succeeded" || d.amountPennies <= 0) return null;
  const [decl] = await db.select({ id: giftAidDeclarations.id }).from(giftAidDeclarations).where(eq(giftAidDeclarations.contributionId, donationContributionId)).limit(1);
  return { amountPennies: d.amountPennies, giftAid: !!decl };
}

/** Whether a booking still stands, hours after it was paid for: the event is on,
 *  and the booker's own place (or, with none, any place of theirs) is live. */
async function stillBooked(contributionId: string, memberId: string, eventId: string): Promise<boolean> {
  const [ev] = await db.select({ cancelledAt: events.cancelledAt }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev || ev.cancelledAt) return false;
  const seats = await db.select({ memberId: eventTickets.memberId, cancelledAt: eventTickets.cancelledAt }).from(eventTickets).where(eq(eventTickets.contributionId, contributionId));
  const own = seats.filter((s) => s.memberId === memberId);
  return (own.length ? own : seats).some((s) => !s.cancelledAt);
}

/**
 * Confirm a booking to the person who made it. Once per ticket contribution —
 * the money row the place points at — so a redelivered webhook, a reloaded
 * success page or a second call from the route all find it done.
 *
 * Called from two places, for the two moments a place becomes real: the booking
 * route, for a free place (nothing to settle, so there is no webhook to wait
 * for); and `settle_contribution`, for a paid one. A donation added to the same
 * booking is folded into the "Paid" line rather than receipted separately: one
 * press of one button is one email.
 *
 * The joining link is the booker's own seat's personal Zoom link where one was
 * registered at booking, else the event's shared one, else no row at all — the
 * same preference the attend reminder applies. A hybrid event carries both a
 * venue and a link, so "Where" is the venue and the link is its own row.
 */
export async function sendBookingConfirmation(ticketContributionId: string, donationContributionId?: string | null): Promise<Outcome> {
  const [ticket] = await db
    .select({ id: contributions.id, memberId: contributions.memberId, amountPennies: contributions.amountPennies, status: contributions.status, type: contributions.type, metadata: contributions.metadata, source: contributions.source, paymentIntentId: contributions.stripePaymentIntentId })
    .from(contributions)
    .where(eq(contributions.id, ticketContributionId))
    .limit(1);
  if (!ticket || ticket.type !== "event_ticket" || !ticket.memberId) return "not_sent";
  if (ticket.status !== "succeeded") return noLongerTrue(ticket.memberId, bookingKind(ticket.id));
  const eventId = str(ticket.metadata, "eventId");
  if (!eventId) return "not_sent";
  const ev = await loadEventForEmail(eventId);
  if (!ev) return "not_sent";
  const to = await recipient(ticket.memberId);
  if (!to) return "not_sent";
  if (inRetryJob.getStore() && ticket.metadata?.recording !== true && !(await stillBooked(ticket.id, ticket.memberId, eventId))) return noLongerTrue(ticket.memberId, bookingKind(ticket.id));

  // A bought recording has no date, place or joining link: its own, shorter
  // email. Same claim, same retry.
  if (ticket.metadata?.recording === true) {
    return sendOnce({
      memberId: ticket.memberId,
      to: to.email,
      key: "recording-booked",
      kind: bookingKind(ticket.id),
      vars: { first_name: to.firstName, event_title: ev.title, paid: ticket.amountPennies > 0 ? pounds(ticket.amountPennies) : "Free" },
      ctaUrl: `${baseUrl()}/events/${ev.slug}#recordings`,
      retry: { fn: "booking", ticketContributionId: ticket.id, donationContributionId: null },
    });
  }

  // The booker's own place: the one they are in.
  const [seat] = await db
    .select({ joinUrl: eventTickets.zoomJoinUrl })
    .from(eventTickets)
    .where(and(eq(eventTickets.contributionId, ticket.id), eq(eventTickets.memberId, ticket.memberId)))
    .orderBy(asc(eventTickets.createdAt))
    .limit(1);
  const online = ev.format === "online" || ev.format === "hybrid";
  const joiningLink = online ? (seat?.joinUrl || ev.joinUrl || "") : "";

  const quantity = typeof ticket.metadata?.quantity === "number" ? ticket.metadata.quantity : 1;
  const tickets = `${quantity} × ${str(ticket.metadata, "ticket") ?? "Place"}`;
  const gift = donationContributionId ? await giftOn(donationContributionId) : null;
  // "Free", not "£0": a comped committee place and an event with no charge are
  // the same fact to the person holding the seat.
  const places = ticket.amountPennies > 0 ? pounds(ticket.amountPennies) : "Free";
  const paid = gift ? `${places}, plus a ${pounds(gift.amountPennies)} donation${gift.giftAid ? " with Gift Aid" : ""}` : places;

  const where = ev.venue ?? (online ? "Online" : "To be confirmed");
  // 🛑 THE ACCOUNT BUTTON ONLY FOR SOMEBODY WHO CAN SIGN IN. A guest who booked
  // with a name and an address is a contact with no login, and a button to
  // /account lands them on a sign-in they cannot use.
  const signsIn = await canSignInToAccount(ticket.memberId);
  const ctaUrl = signsIn ? `${baseUrl()}/account` : null;
  // The refund line says "from your account" only to somebody /account will
  // offer the button to: they sign in, hold the place they paid for, and the
  // payment is one Stripe can refund (`cancelOwnTicket` asks the same).
  // Everyone else is told where to ask. As at the send: a booking made after
  // the window has closed reads as non-refundable.
  const selfCancel = signsIn && seat != null && (await stripeCanRefund(ticket));
  const retry: PaymentEmailRetry = { fn: "booking", ticketContributionId: ticket.id, donationContributionId: donationContributionId ?? null };
  return sendOnce({
    memberId: ticket.memberId,
    to: to.email,
    key: "booking-confirmed",
    kind: bookingKind(ticket.id),
    vars: {
      first_name: to.firstName,
      event_title: ev.title,
      event_when: eventWhen(ev.startsAt, ev.endsAt),
      where,
      joining_link: joiningLink,
      tickets,
      paid,
      terms: bookingTerms({ paid: ticket.amountPennies > 0, personalLink: Boolean(online && seat?.joinUrl), startsAt: ev.startsAt, refundPolicy: await refundPolicyOf(eventId), now: new Date(), selfCancel, contactUrl: `${baseUrl()}/contact` }),
    },
    ctaUrl,
    retry,
  });
}

/** Receipt a gift. Gift Aid appears only where a declaration was recorded
 *  against THIS gift (services/gift-aid.ts) — declared, not claimed, and the
 *  line says what the Society CAN reclaim, at the rate lib/gift-aid.ts holds. */
export async function sendDonationReceipt(contributionId: string): Promise<Outcome> {
  const [c] = await db
    .select({ id: contributions.id, memberId: contributions.memberId, amountPennies: contributions.amountPennies, status: contributions.status, type: contributions.type, metadata: contributions.metadata })
    .from(contributions)
    .where(eq(contributions.id, contributionId))
    .limit(1);
  if (!c || c.type !== "donation" || !c.memberId) return "not_sent";
  if (c.status !== "succeeded") return noLongerTrue(c.memberId, receiptKind(c.id));
  const to = await recipient(c.memberId);
  if (!to) return "not_sent";
  const [decl] = await db.select({ id: giftAidDeclarations.id }).from(giftAidDeclarations).where(eq(giftAidDeclarations.contributionId, c.id)).limit(1);
  return sendOnce({
    memberId: c.memberId,
    to: to.email,
    key: "donation-receipt",
    kind: receiptKind(c.id),
    vars: {
      first_name: to.firstName,
      fund: donationFundLabel(str(c.metadata, "fund") ?? "general"),
      amount: pounds(c.amountPennies),
      date: longDate(new Date()),
      gift_aid: decl ? `Declared. We can reclaim ${pounds(giftAidPennies(c.amountPennies))} from HMRC at no cost to you.` : "",
      charity: ORG_RECEIPT_LINE,
    },
    retry: { fn: "donation", contributionId: c.id },
  });
}

const SET_WITH_OUR_LINK = "Set a password with the link we emailed you, then sign in.";

/**
 * A buyer of a journal article, issue or event recording whose record is
 * archived cannot sign in. Where the monthly
 * job filed it, the address on the record is emailed a link that brings it back
 * when used; otherwise the office is told. Once per payment, and only for a
 * paid purchase. Nothing here shows on the page the buyer sees.
 *
 * `paidById` is the payment asking, where it is not the purchase itself: buying
 * again what they already hold is given back, and the link is for the purchase
 * they hold.
 */
export async function sendRestoreLink(contributionId: string, paidById: string = contributionId): Promise<Outcome> {
  const [c] = await db
    .select({ id: contributions.id, memberId: contributions.memberId, status: contributions.status, type: contributions.type, metadata: contributions.metadata })
    .from(contributions)
    .where(eq(contributions.id, contributionId))
    .limit(1);
  const recording = c?.type === "event_ticket" && c.metadata?.recording === true;
  if (!c?.memberId || (c.type !== "article_purchase" && c.type !== "issue_purchase" && !recording)) return "not_sent";
  if (c.status !== "succeeded") return noLongerTrue(c.memberId, restoreKind(paidById));
  const verdict = await purchaseRestoreVerdict(c.memberId, c.id);
  if (verdict === "office") await tellStaffArchivedBuyer(c.memberId, c.id, await describeContribution(c), recording);
  const to = verdict === "restore" ? await recipient(c.memberId) : null;
  if (!to) return noLongerTrue(c.memberId, restoreKind(paidById));
  const path = await issueRestoreToken(c.memberId, to.email, c.id);
  const url = `${baseUrl()}${path}`;
  // A link nobody holds is ended, whatever stopped it: the retry makes its own.
  let held = false;
  try {
    return await sendOnce({
      memberId: c.memberId,
      to: to.email,
      ...(await restoreEmail(c)),
      kind: restoreKind(paidById),
      ctaUrl: url,
      // Staff read the copy kept on the record, and the link opens the account.
      kept: (text) => text.replaceAll(url, ""),
      retry: { fn: "restore-link", contributionId: c.id, paidById },
      mayHaveLeft: () => (held = true),
    });
  } finally {
    if (!held) await discardPasswordLink(path);
  }
}

/** Once per purchase: the success page and Stripe's redelivery both ask. A
 *  notice that did not leave gives its turn back and is tried again by the job,
 *  as the payment emails are. */
async function tellStaffArchivedBuyer(memberId: string, contributionId: string, item: string, recording: boolean): Promise<void> {
  const key = `archived-buyer:${contributionId}`;
  let told = false;
  try {
    if (!(await consume(key, 1, 30 * 24 * 60 * 60))) return;
    const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, memberId)).limit(1);
    const { noticeText, sendStaffNotice } = await import("./staff-change-notice.js");
    told = await sendStaffNotice({
      headline: recording ? "An archived record bought a recording" : "An archived record bought from the journal",
      what: `${noticeText(m ? nameOf(m) : "")} paid for “${noticeText(item)}”. Their record is archived and has not been restored, so they can’t sign in to ${recording ? "watch" : "read"} it. Reinstate the record if they should.`,
      at: new Date(),
    });
    if (!told) await clearLimit(key);
  } catch (e) {
    console.error(`[payment-emails] staff not told of an archived buyer (${e instanceof Error ? e.message : String(e)})`);
  }
  if (told) return;
  const job = inRetryJob.getStore();
  // The last attempt fails too, so monitoring counts it.
  if (job) throw new Error(`archived buyer notice for ${contributionId} not sent`);
  try {
    const { enqueuePaymentEmailRetry } = await import("./jobs.js");
    await enqueuePaymentEmailRetry({ fn: "restore-link", contributionId });
  } catch {
    // The queue being unreachable must not fail a settlement.
  }
}

/**
 * A journal receipt's "To read" row, and the button's address for a buyer
 * who can sign in. Never a password link: a buyer with no password is pointed
 * at the one already emailed to them (`sendPurchaseAccessLink`, a welcome).
 * An archived record gets a row only once its restoring link has gone
 * (`sendRestoreLink`), and a failed lookup none: an optional row must not cost
 * the buyer their receipt.
 */
async function howToRead(c: { id: string; memberId: string; type: string; metadata: Record<string, unknown> | null }): Promise<{ line: string; url: string | null }> {
  const nothing = { line: "", url: null };
  if (c.type === "registration_fee") return nothing;
  try {
    const [m] = await db.select({ filingState: members.filingState }).from(members).where(eq(members.id, c.memberId)).limit(1);
    if (!m) return nothing;
    if (!canSignIn(m)) {
      const [sent] = await db
        .select({ id: memberCommunications.id })
        .from(memberCommunications)
        .where(and(eq(memberCommunications.memberId, c.memberId), eq(memberCommunications.externalRef, restoreKind(c.id)), ne(memberCommunications.body, WELCOME_UNCONFIRMED)))
        .limit(1);
      return sent ? { line: SET_WITH_OUR_LINK, url: null } : nothing;
    }
    if (await canSignInToAccount(c.memberId)) {
      const isArticle = c.type === "article_purchase";
      const table = isArticle ? journalArticles : journalIssues;
      const id = str(c.metadata, isArticle ? "articleId" : "issueId");
      const [row] = id && UUID_RE.test(id) ? await db.select({ slug: table.slug }).from(table).where(eq(table.id, id)).limit(1) : [];
      return { line: "Sign in to your account.", url: row ? `${baseUrl()}/journal/${isArticle ? "" : "issues/"}${row.slug}` : null };
    }
    const [link] = await db
      .select({ id: passwordResetTokens.id })
      .from(passwordResetTokens)
      .where(and(eq(passwordResetTokens.memberId, c.memberId), inArray(passwordResetTokens.purpose, ["welcome", "set-password"]), isNull(passwordResetTokens.usedAt), gt(passwordResetTokens.expiresAt, sql`now()`)))
      .limit(1);
    return link ? { line: SET_WITH_OUR_LINK, url: null } : nothing;
  } catch (e) {
    console.error(`[payment-emails] receipt sent without "To read" (${e instanceof Error ? e.message : String(e)})`);
    return nothing;
  }
}

/** Receipt a one-off purchase: an article, an issue, the registration fee.
 *  Every other type has an email of its own and is refused here, so a caller
 *  that routes a ticket or a gift this way gets silence rather than a double. */
export async function sendPurchaseReceipt(contributionId: string): Promise<Outcome> {
  const [c] = await db
    .select({ id: contributions.id, memberId: contributions.memberId, amountPennies: contributions.amountPennies, status: contributions.status, type: contributions.type, metadata: contributions.metadata })
    .from(contributions)
    .where(eq(contributions.id, contributionId))
    .limit(1);
  if (!c || !c.memberId) return "not_sent";
  if (c.type !== "article_purchase" && c.type !== "issue_purchase" && c.type !== "registration_fee") return "not_sent";
  if (c.status !== "succeeded") return noLongerTrue(c.memberId, receiptKind(c.id));
  const to = await recipient(c.memberId);
  if (!to) return "not_sent";
  const read = await howToRead({ id: c.id, memberId: c.memberId, type: c.type, metadata: c.metadata });
  return sendOnce({
    memberId: c.memberId,
    to: to.email,
    key: "purchase-receipt",
    kind: receiptKind(c.id),
    vars: { first_name: to.firstName, item: await describeContribution(c), amount: pounds(c.amountPennies), date: longDate(new Date()), charity: ORG_RECEIPT_LINE, how_to_read: read.line },
    ctaUrl: read.url,
    retry: { fn: "purchase", contributionId: c.id },
  });
}

/**
 * What `settle_contribution` sends once the money is recorded: the rows one
 * Checkout Session paid for, primary first, companions after.
 *
 * One email per payment. A ticket in the set means a booking confirmation, with
 * any gift in the same set folded into its "Paid" line; a gift alone means a
 * donation receipt; anything else is a purchase receipt per row. A gift added to
 * a FREE place arrives here alone — the £0 seat settled at booking and was
 * confirmed from the route the moment Stripe agreed to take the gift — so it is
 * receipted as the gift it is, and the two emails are about two things.
 */
export async function sendSettlementEmails(contributionIds: string[]): Promise<void> {
  try {
    const ids = contributionIds.filter((id) => UUID_RE.test(id));
    if (!ids.length) return;
    const rows = await db.select({ id: contributions.id, type: contributions.type, status: contributions.status, metadata: contributions.metadata }).from(contributions).where(inArray(contributions.id, ids));
    // Keep the caller's order: the primary decides, companions follow.
    const settled = ids.map((id) => rows.find((r) => r.id === id)).filter((r): r is NonNullable<typeof r> => !!r && r.status === "succeeded");
    const ticket = settled.find((r) => r.type === "event_ticket");
    const gift = settled.find((r) => r.type === "donation");
    if (ticket) {
      // A bought recording is watched signed in, so an archived buyer's link
      // goes first, as for the journal below.
      if (ticket.metadata?.recording === true) await sendRestoreLink(ticket.id).catch((e) => console.error(`[payment-emails] no restoring link (${e instanceof Error ? e.message : String(e)})`));
      await sendBookingConfirmation(ticket.id, gift?.id ?? null);
      return;
    }
    if (gift) {
      await sendDonationReceipt(gift.id);
      return;
    }
    for (const r of settled) {
      // First, so the receipt can point at the link.
      // A fault here must not cost the buyer the receipt.
      await sendRestoreLink(r.id).catch((e) => console.error(`[payment-emails] no restoring link (${e instanceof Error ? e.message : String(e)})`));
      await sendPurchaseReceipt(r.id);
    }
  } catch {
    // Best-effort, like every send in services/stripe.ts: the money is
    // recorded, and a mail fault must never fail the webhook over it.
  }
}

/**
 * Tell the payer the office has refunded them from the Stripe Dashboard.
 *
 * Called from `record_refund` (services/stripe.ts) with the rows the refund was
 * spread over and the total it moved THIS time — a partial refund names its own
 * amount, not the running total. Keyed on Stripe's refund id where the event
 * carries one, else on the charge and its running total, which a replay repeats
 * and a second partial does not. Harbour's OWN refunds never reach here: the
 * cancellation email that goes with them already says what happened to the
 * money, and `record_refund` recognises them by the `refunded_at` claim.
 */
export async function sendRefundNotice(args: { memberId: string; refundedPennies: number; contributionIds: string[]; ref: string; on?: string }): Promise<Outcome> {
  const to = await recipient(args.memberId);
  if (!to || args.refundedPennies <= 0) return "not_sent";
  const ids = args.contributionIds.filter((id) => UUID_RE.test(id));
  const rows = ids.length ? await db.select({ id: contributions.id, type: contributions.type, metadata: contributions.metadata }).from(contributions).where(inArray(contributions.id, ids)) : [];
  const items: string[] = [];
  for (const r of rows) items.push(await describeContribution(r));
  return sendOnce({
    memberId: args.memberId,
    to: to.email,
    key: "payment-refunded",
    kind: refundKind(args.ref),
    vars: { first_name: to.firstName, amount: pounds(args.refundedPennies), item: items.length ? joinAnd(items) : "your payment", date: longDate(args.on ? new Date(args.on) : new Date()) },
    retry: { fn: "refund", memberId: args.memberId, refundedPennies: args.refundedPennies, contributionIds: args.contributionIds, ref: args.ref, on: args.on },
  });
}

/** The person a payment belongs to, for `record_refund`: the first row on the
 *  charge that names one. Exported so the settlement need not repeat the read. */
export async function payerOf(contributionIds: string[]): Promise<string | null> {
  const ids = contributionIds.filter((id) => UUID_RE.test(id));
  if (!ids.length) return null;
  const [row] = await db
    .select({ memberId: contributions.memberId })
    .from(contributions)
    .where(and(inArray(contributions.id, ids), isNotNull(contributions.memberId)))
    .orderBy(desc(contributions.amountPennies))
    .limit(1);
  return row?.memberId ?? null;
}
