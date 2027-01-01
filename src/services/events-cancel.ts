import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { contributions, eventProposalCalls, eventProposals, eventTickets, events, members } from "../db/schema/index.js";
import { recordAudit } from "./audit.js";
import { type Actor } from "./authz.js";
import { assertEventAccess, assertTicketAccess } from "./event-access.js";
import { withoutTitle } from "../lib/member-name.js";
import { eventDays } from "../lib/format.js";
import { editableEmailDef } from "../lib/system-email-templates.js";
import { guestWho, type MissedEmail, refusedByList, tellStaffMissed } from "./refused-email-notice.js";
import { asRefundPolicy, refundOpen, seatShareOf } from "../lib/event-refund.js";

// Cancelling a ticket, deleting and cancelling an event, and telling the people
// booked. Re-exported by `services/events.ts`.

// ── Cancellation ─────────────────────────────────────────────────────────────
// Cancelling is SOFT everywhere: the ticket/event row stays, so the audit trail
// and the money record survive and historical attendance isn't rewritten. What
// changes is that the seat is released, "who's coming" excludes them, any Zoom
// link is revoked, what was paid is refunded (`refundContribution`, which
// decides and never throws), and the person is told.

export type CancelResult =
  | { ok: true; notified: boolean; refunded: boolean; refundFailed: boolean; refundUnconfirmed: boolean }
  | { ok: false; reason: "not_found" | "already" };

/** Cancel ONE person's booking. Frees their seat, revokes their Zoom link, tells
 *  them. Events write. */
export async function cancelTicket(actor: Actor, ticketId: string, opts: { reason?: string } = {}): Promise<CancelResult> {
  if (!UUID_RE.test(ticketId)) return { ok: false, reason: "not_found" };
  await assertTicketAccess(actor, ticketId, "write");
  return cancelTicketRow(actor, ticketId, opts);
}

/**
 * Can Stripe give this payment back on the spot? Not a payment the office
 * recorded by hand (it went back the way it was taken), not one with no Stripe
 * payment behind it, and not while Stripe is not configured. A member's own
 * cancel is offered only where it can: anywhere else the refund would wait on a
 * person, so the member is sent to ask instead.
 */
export async function stripeCanRefund(c: { source: string | null; paymentIntentId: string | null }): Promise<boolean> {
  if (c.source === "manual" || !c.paymentIntentId) return false;
  const { isStripeConfigured } = await import("./stripe-client.js");
  return isStripeConfigured();
}

/** The longer reason below is the record's and the audit's; the member's own
 *  cancel email (`booking-cancelled-own`) carries no note. */
const OWN_CANCEL_REASON = "Cancelled by the member inside the refund period.";

/**
 * A member cancels THEIR OWN paid place (the button on /account).
 *
 * 🛑 INSIDE THE EVENT'S REFUND WINDOW ONLY, and refused outside it
 * (`not_refundable`): the same refund path as staff, with the same guards, runs
 * on the spot. Cancelling outside the window is not offered without a refund,
 * because a member who presses Cancel late would lose their money without
 * having been told; staff can still cancel and refund anyone at any time
 * (`cancelTicket`), so a late request goes to them. Only a place the member
 * holds AND paid for: the refund goes back to whoever paid, and a free place
 * has nothing to give back. And only a payment Stripe can refund
 * (`stripeCanRefund`, else `office_refund`), refused BEFORE the place is
 * claimed, so the member is never left cancelled and waiting on money.
 */
export async function cancelOwnTicket(actor: Actor, ticketId: string, now: Date = new Date()): Promise<CancelResult | { ok: false; reason: "not_refundable" | "office_refund" }> {
  if (!actor?.id || !UUID_RE.test(ticketId)) return { ok: false, reason: "not_found" };
  const [t] = await db
    .select({
      cancelledAt: eventTickets.cancelledAt,
      holderId: eventTickets.memberId,
      payerId: contributions.memberId,
      paidPennies: contributions.amountPennies,
      paidStatus: contributions.status,
      contributionId: eventTickets.contributionId,
      amountPennies: contributions.amountPennies,
      refundedPennies: contributions.refundAmountPennies,
      compPlaces: contributions.metadata,
      source: contributions.source,
      paymentIntentId: contributions.stripePaymentIntentId,
      startsAt: events.startsAt,
      policy: events.refundPolicy,
    })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .leftJoin(contributions, eq(contributions.id, eventTickets.contributionId))
    .where(eq(eventTickets.id, ticketId))
    .limit(1);
  if (!t || t.holderId !== actor.id) return { ok: false, reason: "not_found" };
  if (t.cancelledAt) return { ok: false, reason: "already" };
  const paidByThem = t.payerId === actor.id && t.paidStatus === "succeeded" && (t.paidPennies ?? 0) > 0;
  if (!paidByThem || !refundOpen(t.startsAt, asRefundPolicy(t.policy), now)) return { ok: false, reason: "not_refundable" };
  if (!(await stripeCanRefund({ source: t.source, paymentIntentId: t.paymentIntentId }))) return { ok: false, reason: "office_refund" };
  // A place whose share is nothing (a free place on a paid booking, or money
  // already given back) has no refund to make: refused as /account already does,
  // so a stale press never reads as a refund that failed.
  const left = (t.paidPennies ?? 0) - (t.refundedPennies ?? 0);
  const seats = t.contributionId ? await db.select({ id: eventTickets.id, cancelledAt: eventTickets.cancelledAt, pricePennies: eventTickets.pricePennies }).from(eventTickets).where(eq(eventTickets.contributionId, t.contributionId)) : [];
  const share = seatShareOf(seats, ticketId, { amountPennies: t.paidPennies ?? 0, compPlaces: Number(t.compPlaces?.compPlaces ?? 0) || 0 });
  if (left <= 0 || Math.min(share.refundPennies ?? left, left) <= 0) return { ok: false, reason: "not_refundable" };
  return cancelTicketRow(actor, ticketId, { reason: OWN_CANCEL_REASON, ownCancel: true });
}

/** `note` is what the person is told, where it differs from the reason kept on
 *  the place (a member's own cancel); otherwise they read the reason. */
async function cancelTicketRow(actor: Actor, ticketId: string, opts: { reason?: string; ownCancel?: boolean } = {}): Promise<CancelResult> {
  const [t] = await db
    .select({
      id: eventTickets.id,
      cancelledAt: eventTickets.cancelledAt,
      eventId: eventTickets.eventId,
      memberId: eventTickets.memberId,
      attendeeName: eventTickets.attendeeName,
      attendeeEmail: eventTickets.attendeeEmail,
      contributionId: eventTickets.contributionId,
      payerId: contributions.memberId,
    })
    .from(eventTickets)
    .leftJoin(contributions, eq(contributions.id, eventTickets.contributionId))
    .where(eq(eventTickets.id, ticketId))
    .limit(1);
  if (!t) return { ok: false, reason: "not_found" };
  if (t.cancelledAt) return { ok: false, reason: "already" };

  const reason = opts.reason?.trim() || null;
  // Claimed, not just written: a place of a booking for several refunds its own
  // share, so a double press must not cancel it, and refund it, twice.
  const claimed = await db
    .update(eventTickets)
    .set({ cancelledAt: new Date(), cancellationReason: reason })
    .where(and(eq(eventTickets.id, ticketId), isNull(eventTickets.cancelledAt)))
    .returning({ id: eventTickets.id });
  if (!claimed[0]) return { ok: false, reason: "already" };

  // Refund what they paid. Safe for free/unpaid/already-refunded bookings (it
  // decides), idempotent, and it never throws — a Stripe problem must not leave
  // the booking half-cancelled. A failure is recorded on the contribution for the
  // office to pick up. One place of a booking for several gives back that
  // place's share, and the rest of the booking stays paid for (`seatShare`).
  const { refundContribution, expireOpenCheckout } = await import("./stripe.js");
  const share = t.contributionId ? await seatShare(t.contributionId, t.id) : null;
  const refund = t.contributionId ? await refundContribution(t.contributionId, { note: `Event booking cancelled${reason ? `: ${reason}` : "."}`, actor, amountPennies: share?.refundPennies }) : null;
  const refunded = refund?.ok === true && refund.refunded;
  // Not paid yet, and they may be on Stripe's page right now: close it, so a
  // cancelled booking cannot be paid for a minute later. Only once none of the
  // booking's places is left, since the page is paying for all of them.
  if (t.contributionId && share?.nothingLeft) await expireOpenCheckout(t.contributionId);

  // Their personal Zoom link must stop working — that's the whole point of
  // per-person links. Best-effort + dormant-safe.
  const { revokeTicketRegistration } = await import("./event-zoom.js");
  await revokeTicketRegistration(ticketId);

  // Told as the person in the place. "We've refunded your payment" only if the
  // payment was theirs: a place somebody else booked for them cost them nothing.
  const theirs = t.memberId != null && t.memberId === t.payerId;
  const refundFailed = refund?.ok === false && refund.reason === "error";
  const refundUnconfirmed = refund?.ok === false && refund.reason === "unconfirmed";
  const missed: Missed = { refused: [], unconfirmed: [] };
  // An email that throws stops neither the freed place being offered nor this
  // cancellation's answer.
  let notified = false;
  try {
    notified = await notifyBookingCancelled(missed, ticketId, t.eventId, { memberId: t.memberId, name: t.attendeeName, email: t.attendeeEmail }, reason, refunded && theirs, theirs && refundUnconfirmed ? REFUND_UNCONFIRMED_LINE : opts.ownCancel && theirs && refundFailed ? REFUND_FAILED_LINE : undefined, !!opts.ownCancel);
  } catch (e) {
    console.error(`[events-cancel] ${ticketId}: the holder was not told (${e instanceof Error ? e.message : String(e)})`);
    const once = `booking-cancelled:${ticketId}`;
    // The subject was never read: the email's name on System emails instead.
    const subject = editableEmailDef(opts.ownCancel ? "booking-cancelled-own" : "booking-cancelled")!.name;
    if (t.memberId) missed.unconfirmed.push({ memberId: t.memberId, subject, once });
    else if (t.attendeeEmail) missed.unconfirmed.push({ memberId: null, name: t.attendeeName ?? "", who: guestWho(t.attendeeEmail), subject, once });
  }
  await tellStaffMissed("refused", BOOKING_HEADLINES.refused, missed.refused);
  await tellStaffMissed("unconfirmed", BOOKING_HEADLINES.unconfirmed, missed.unconfirmed);
  // The place is free again: the next person on the waiting list hears first.
  const { offerReturnedPlaces } = await import("./event-waiting-list.js");
  await offerReturnedPlaces(t.eventId, 1);
  return { ok: true, notified, refunded, refundFailed, refundUnconfirmed };
}

/**
 * What cancelling one place gives back, read AFTER it is cancelled.
 *
 * 🛑 A booking of several places is one payment (`bookEvent` books one place;
 * older bookings hold several), and cancelling one of its places refunds that
 * place's share, not the whole payment. The share is the place's own
 * `price_pennies` (such a booking can hold places at two prices); a place with
 * none takes the booking's amount over the places paid for. The last place
 * still booked takes whatever is left, so cancelling every place gives back
 * exactly what was paid. `refundPennies` is undefined where the whole of what is
 * left goes back: a booking of one place, or the last of several.
 */
async function seatShare(contributionId: string, ticketId: string): Promise<{ refundPennies: number | undefined; nothingLeft: boolean }> {
  const seats = await db.select({ id: eventTickets.id, cancelledAt: eventTickets.cancelledAt, pricePennies: eventTickets.pricePennies }).from(eventTickets).where(eq(eventTickets.contributionId, contributionId));
  const [c] = await db.select({ amountPennies: contributions.amountPennies, metadata: contributions.metadata }).from(contributions).where(eq(contributions.id, contributionId)).limit(1);
  return seatShareOf(seats, ticketId, { amountPennies: c?.amountPennies ?? 0, compPlaces: Number(c?.metadata?.compPlaces ?? 0) || 0 });
}


type DeleteRefused = { ok: false; reason: "not_found" | "published" | "has_bookings" | "has_proposals" } | { ok: false; reason: "has_buyers"; buyers: number };

/**
 * Delete an event that was never published.
 *
 * CANCEL AND DELETE ARE FOR DIFFERENT THINGS. Cancelling is an announcement: it
 * tells people who booked that a real event is off, emails them and refunds
 * them. A draft nobody ever saw has nobody to tell, and cancelling one would
 * leave an event tagged both "Draft" and "Cancelled", which is not a state, on
 * the list for good.
 *
 * So: never published → delete, and it goes. Published, ever → refuse, because
 * somebody may hold a ticket or a calendar entry, and the answer there is
 * cancelEvent. `published` is the flag the public page reads, so it is also the
 * honest test for "has anyone been able to see this".
 */
export async function deleteEvent(
  actor: Actor,
  eventId: string,
): Promise<{ ok: true } | DeleteRefused> {
  if (!UUID_RE.test(eventId)) return { ok: false, reason: "not_found" };
  await assertEventAccess(actor, eventId, "write");

  // 🛑 CHECKS AND DELETE UNDER ONE LOCK ON THE EVENT'S ROW. A booking or a
  // recording purchase takes a key share on it (its foreign key), so one in
  // flight is counted here, and a later one waits and finds no event.
  const done = await db.transaction(async (tx): Promise<DeleteRefused | { ok: true; proposalsFormId: string | null }> => {
    const [row] = await tx
      .select({ id: events.id, published: events.published, proposalsFormId: events.proposalsFormId })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1)
      .for("update");
    if (!row) return { ok: false, reason: "not_found" };
    if (row.published) return { ok: false, reason: "published" };

    // Belt and braces: a draft shouldn't have bookings, but if one somehow does,
    // deleting it would drop a record of money or an attendance without saying so.
    const [booked] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(eventTickets)
      .where(eq(eventTickets.eventId, eventId));
    if (Number(booked?.n ?? 0) > 0) return { ok: false, reason: "has_bookings" };

    // A bought recording would go with it (its ticket rows cascade away).
    const { recordingBuyerCount } = await import("./event-recording-sales.js");
    const buyers = await recordingBuyerCount(eventId, tx);
    if (buyers > 0) return { ok: false, reason: "has_buyers", buyers };

    // Nor one somebody has proposed a session for (an event unpublished after
    // its call opened): the proposals are somebody's work, and the foreign key
    // would refuse the delete anyway (event_proposals.event_id is RESTRICT).
    const [proposed] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(eventProposals)
      .where(eq(eventProposals.eventId, eventId));
    if (Number(proposed?.n ?? 0) > 0) return { ok: false, reason: "has_proposals" };

    // Each unsent call email is withdrawn as the Emails tab's remove does it:
    // its campaign off the schedule and filed as a withdrawn call, so the draft
    // left in Emails never reads as scheduled, nor sends as an ordinary draft.
    const unsent = await tx
      .select({ id: eventProposalCalls.id })
      .from(eventProposalCalls)
      .where(and(eq(eventProposalCalls.eventId, eventId), isNull(eventProposalCalls.sentAt)));
    if (unsent.length > 0) {
      const { removeConferenceCall } = await import("./conference-calls.js");
      for (const c of unsent) await removeConferenceCall(actor, c.id);
    }

    await tx.delete(events).where(eq(events.id, eventId));
    return { ok: true, proposalsFormId: row.proposalsFormId };
  });
  if (!done.ok) return done;
  // Its call for proposals goes with it, unless somebody has answered it.
  const { dropProposalFormOf } = await import("./event-proposals.js");
  await dropProposalFormOf(done.proposalsFormId);
  return { ok: true };
}

/**
 * Cancel a WHOLE event: tell everyone booked, refund them, cancel their
 * tickets, tear down the Zoom meeting.
 *
 * Not the same as unpublishing. The event stays visible and says plainly that
 * it's cancelled, because people booked it and may still arrive otherwise.
 * Events write.
 */
export async function cancelEvent(
  actor: Actor,
  eventId: string,
  opts: { reason?: string } = {},
): Promise<{ ok: true; notified: number; refunded: number; refundFailures: number; refundsUnconfirmed: number } | { ok: false; reason: "not_found" | "already" }> {
  if (!UUID_RE.test(eventId)) return { ok: false, reason: "not_found" };
  await assertEventAccess(actor, eventId, "write");
  const [ev] = await db
    .select({ id: events.id, title: events.title, startsAt: events.startsAt, endsAt: events.endsAt, cancelledAt: events.cancelledAt })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!ev) return { ok: false, reason: "not_found" };
  if (ev.cancelledAt) return { ok: false, reason: "already" };

  const reason = opts.reason?.trim() || null;
  const now = new Date();
  // 🛑 THE CANCELLATION IS CLAIMED, conditional on nobody having cancelled it
  // first, before anyone is emailed: a double press, or two staff at once, both
  // pass the read above, and without the claim both would tell every booker.
  const claimed = await db
    .update(events)
    .set({ cancelledAt: now, cancellationReason: reason, bookingOpen: false })
    .where(and(eq(events.id, eventId), isNull(events.cancelledAt)))
    .returning({ id: events.id });
  if (claimed.length === 0) return { ok: false, reason: "already" };

  // Read BEFORE cancelling the tickets, so the recipient list is still intact.
  // `payerId`: who booked the place, whose money a refund returns.
  const holders = await db
    .select({ memberId: eventTickets.memberId, name: eventTickets.attendeeName, email: eventTickets.attendeeEmail, contributionId: eventTickets.contributionId, payerId: contributions.memberId })
    .from(eventTickets)
    .leftJoin(contributions, eq(contributions.id, eventTickets.contributionId))
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt)));

  await db
    .update(eventTickets)
    .set({ cancelledAt: now, cancellationReason: reason ?? "The event was cancelled." })
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt)));

  // Remove the Zoom meeting so nobody holds a working link to a session no one
  // will host (ends it first if it's somehow already running).
  const { teardownEventMeeting } = await import("./event-zoom.js");
  await teardownEventMeeting(eventId);

  // Refund everyone who paid, then tell them — so the email can say truthfully
  // whether their money is on its way back. Sequential on purpose: refunds move
  // real money, and a burst of parallel Stripe calls is not worth the seconds.
  //
  // ONCE PER PAYMENT, not per place: a booking for three places is one payment,
  // refunded in full once. Counted per payment too, as the refunds are.
  //
  // A booking not yet paid for may be on Stripe's page right now: its page is
  // closed, so nobody pays for a place at an event that is off.
  const { refundContribution, expireOpenCheckout } = await import("./stripe.js");
  let notified = 0;
  const missed: Missed = { refused: [], unconfirmed: [] };
  let refunded = 0;
  let refundFailures = 0;
  let refundsUnconfirmed = 0;
  const refundOf = new Map<string, Awaited<ReturnType<typeof refundContribution>>>();
  for (const h of holders) {
    if (!h.contributionId || refundOf.has(h.contributionId)) continue;
    const r = await refundContribution(h.contributionId, { note: `Event cancelled${reason ? `: ${reason}` : "."}`, actor });
    refundOf.set(h.contributionId, r);
    if (r.ok === true && r.refunded) refunded += 1;
    if (r.ok === false && r.reason === "error") refundFailures += 1;
    if (r.ok === false && r.reason === "unconfirmed") refundsUnconfirmed += 1;
    await expireOpenCheckout(h.contributionId);
  }
  // 🛑 ONE EMAIL PER PERSON, not one per place (#801). Each place is its own
  // person's, so a booking for three tells the booker and each of their two
  // guests once; somebody holding two places hears once. "We've refunded your
  // payment" only to somebody whose own payment came back: a guest paid nothing.
  // Whoever paid is told even with no place of their own left (they cancelled
  // theirs and kept their guests'): it is their money.
  const paidBack = (contributionId: string | null): boolean => {
    const r = contributionId ? refundOf.get(contributionId) : undefined;
    return r?.ok === true && r.refunded;
  };
  const refundedFor = (id: string | null): boolean => id != null && holders.some((x) => x.payerId === id && paidBack(x.contributionId));
  const unconfirmedFor = (id: string | null): boolean => id != null && holders.some((x) => {
    const r = x.payerId === id && x.contributionId ? refundOf.get(x.contributionId) : undefined;
    return r?.ok === false && r.reason === "unconfirmed";
  });
  const payers = holders.flatMap((h) => (h.payerId ? [{ memberId: h.payerId, name: null, email: null }] : []));
  const told = new Set<string>();
  for (const h of [...holders, ...payers]) {
    // One person's error stops neither the others nor the audit entry.
    try {
      const to = await bookingRecipient(h);
      if (!to || told.has(to.email.toLowerCase())) continue;
      told.add(to.email.toLowerCase());
      const money = unconfirmedFor(to.id) ? REFUND_UNCONFIRMED_LINE : refundLine(refundedFor(to.id));
      if (await notifyEventCancelled(missed, { ...ev, id: eventId }, to, reason, money)) notified += 1;
    } catch (e) {
      console.error(`[events-cancel] ${eventId}: somebody was not told (${e instanceof Error ? e.message : String(e)})`);
      const subject = `${editableEmailDef("event-cancelled")!.name}: ${ev.title}`;
      if (h.memberId) missed.unconfirmed.push({ memberId: h.memberId, subject, once: `event-cancelled:${eventId}` });
      else if (h.email) missed.unconfirmed.push({ memberId: null, name: h.name ?? "", who: guestWho(h.email), subject, once: `event-cancelled:${eventId}` });
    }
  }
  // One notice of each sort for the whole event, however many it names.
  await tellStaffMissed("refused", { one: "An event cancellation email couldn’t be sent", many: "Event cancellation emails couldn’t be sent" }, missed.refused);
  await tellStaffMissed("unconfirmed", { one: "An event cancellation email is not confirmed as sent", many: "Event cancellation emails are not confirmed as sent" }, missed.unconfirmed);

  // 🛑 The audit entry for the button that emails everyone booked, refunds
  // them and destroys the Zoom meeting. Written LAST, with the outcome in it:
  // the counts are the substance. Each of `refundFailures` is a person just
  // emailed that a refund is coming whose money did not move; the per-refund
  // `payment.refunded` entries say which payments moved, and only this one says
  // how many were meant to and did not.
  //
  // `holders` is the count of live tickets BEFORE the cancel, so "booked" says
  // how many people were affected even when the email or the refund failed.
  //
  // No `subjectId`: that column is a foreign key to MEMBERS, not a generic
  // subject — see the note in updateEvent. The event id travels in `detail`.
  await recordAudit({
    actor,
    action: "event.cancelled",
    subjectLabel: ev.title,
    // Key order is not kept: Postgres stores a jsonb object's keys sorted by
    // length then bytes, so the rail prints them in that order whatever we write.
    // Ids, not names: an erasure scrubs no audit detail. A guest with no record
    // is counted here and named in the office's notice.
    detail: { booked: holders.length, notified, refunded, refundFailures, ...(refundsUnconfirmed ? { refundsUnconfirmed } : {}), ...notSent([...missed.refused, ...missed.unconfirmed]), reason, eventId },
  });
  return { ok: true, notified, refunded, refundFailures, refundsUnconfirmed };
}

/** The same words as the /account notice, for a member's own cancel that Stripe refused. */
export const REFUND_FAILED_LINE = "The refund didn’t go through. Please contact us and we’ll put it right.";

/** For a refund Stripe did not answer for: the email it promises is
 *  `charge.refunded`'s (stripe-settlement.ts). The /account notice says the same. */
export const REFUND_UNCONFIRMED_LINE = "Your refund isn’t confirmed yet. We’ll email you when it is. If you haven’t heard within a week, please contact us.";

/** What to tell them about their money. Only claims a refund when one actually
 *  went through — a free ticket gets no misleading refund promise. */
export const refundLine = (refunded: boolean): string =>
  refunded
    ? "We’ve refunded your payment. It goes back to the card you paid with, and usually appears within 5 to 10 working days."
    : "If you paid for this, we’ll be in touch about a refund.";

/** `name`: what the office is told, for somebody with no record. */
type Recipient = { id: string | null; email: string; firstName: string; name: string };

/** Who did not get, or may not have got, their email. */
type Missed = { refused: MissedEmail[]; unconfirmed: MissedEmail[] };

const notSent = (list: MissedEmail[]) => {
  if (list.length === 0) return {};
  const ids = list.flatMap((m) => (m.memberId ? [m.memberId] : []));
  return { emailsNotSent: list.length, ...(ids.length ? { emailsNotSentTo: ids } : {}) };
};

const BOOKING_HEADLINES = {
  refused: { one: "A booking email couldn’t be sent", many: "Booking emails couldn’t be sent" },
  unconfirmed: { one: "A booking email is not confirmed as sent", many: "Booking emails are not confirmed as sent" },
};

/** Send one cancellation, once: one that did not go, or may not have, is named
 *  to staff by the caller. */
async function sendCancellation(missed: Missed, to: Recipient, key: "booking-cancelled" | "booking-cancelled-own" | "event-cancelled", vars: Record<string, string>, once: string): Promise<boolean> {
  const { sendSystemEmail } = await import("./system-emails.js");
  const { result, subject } = await sendSystemEmail(key, to.email, { vars });
  const missedAs: MissedEmail = to.id ? { memberId: to.id, subject, once } : { memberId: null, name: to.name, who: guestWho(to.email), subject, once };
  if (refusedByList(result)) missed.refused.push(missedAs);
  else if (!result.ok && result.reason === "error") missed.unconfirmed.push(missedAs);
  return result.ok;
}

/** Resolve a booking's recipient (name + email), preferring the linked person. */
async function bookingRecipient(h: { memberId: string | null; name: string | null; email: string | null }): Promise<Recipient | null> {
  if (h.memberId) {
    const [m] = await db.select({ id: members.id, email: members.email, first: members.firstName }).from(members).where(and(eq(members.id, h.memberId), isNull(members.deletedAt))).limit(1);
    if (m?.email) return { id: m.id, email: m.email, firstName: m.first, name: "" };
  }
  if (h.email) return { id: null, email: h.email, firstName: withoutTitle(h.name ?? "").split(" ")[0] ?? "", name: h.name ?? "" };
  return null;
}

/** Tell one person their booking is off. Transactional — no marketing gate. */
async function notifyBookingCancelled(missed: Missed, ticketId: string, eventId: string, holder: { memberId: string | null; name: string | null; email: string | null }, reason: string | null, refunded = false, refundOverride?: string, own = false): Promise<boolean> {
  const to = await bookingRecipient(holder);
  if (!to) return false;
  const [ev] = await db.select({ title: events.title, startsAt: events.startsAt, endsAt: events.endsAt }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) return false;
  const vars = {
    first_name: to.firstName,
    event_title: ev.title,
    event_date: eventDays(ev.startsAt, ev.endsAt),
    // Never leave the {note} slot rendering empty prose.
    note: reason ?? "Your place has been released.",
    refund: refundOverride ?? refundLine(refunded),
  };
  return sendCancellation(missed, to, own ? "booking-cancelled-own" : "booking-cancelled", vars, `booking-cancelled:${ticketId}`);
}

/** Tell one attendee the whole event is off. Transactional. */
async function notifyEventCancelled(missed: Missed, ev: { id: string; title: string; startsAt: Date; endsAt: Date | null }, to: Recipient, reason: string | null, money: string): Promise<boolean> {
  const vars = {
    first_name: to.firstName,
    event_title: ev.title,
    event_date: eventDays(ev.startsAt, ev.endsAt),
    note: reason ?? "We’re sorry for the inconvenience.",
    refund: money,
  };
  return sendCancellation(missed, to, "event-cancelled", vars, `event-cancelled:${ev.id}`);
}
