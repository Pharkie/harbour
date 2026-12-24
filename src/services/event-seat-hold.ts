import Stripe from "stripe";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventSaleOver } from "../lib/event-attendance.js";
import { contributions, eventTickets, events } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { EVENT_SEAT_HOLD_MINUTES, SEAT_HOLD_SWEEP_MARGIN_MINUTES, SEAT_HOLD_UNTRACKED_DAYS } from "../lib/event-seat-hold.js";
import { eventWhen } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { recordAudit } from "./audit.js";
import { claimEmail } from "./email-claim.js";
import { sendClaimedOrQueue } from "./email-resend.js";
import { tellStaffMissed } from "./refused-email-notice.js";
import { loadEventForEmail } from "./event-reminders.js";
import { marketingFooterLinks } from "./unsubscribe.js";
import { applySettlement, RefundReadFailed, getStripe, isStripeConfigured, planSettlement, type Settlement } from "./stripe.js";

// ── Giving back the places an unpaid checkout was holding ────────────────────
//
// A paid event place is held for 30 minutes while its buyer is on Stripe's page
// (lib/event-seat-hold.ts has the why). Three routes end a hold that was never
// paid, and all come through `releaseExpiredBooking`:
//
//  - `releaseAbandonedCheckout`, the moment the buyer comes back through
//    Stripe's back link;
//  - `checkout.session.expired`, the ordinary one, minutes after the hold ends
//    (services/stripe.ts, `release_expired_booking`);
//  - `sweepExpiredSeatHolds`, daily, for the delivery that never arrived. It
//    also settles a booking Stripe says was paid whose settlement never came.
//
// A gift added to a FREE or comped place is the one booking Session that holds
// no place: the place cost nothing and was confirmed when the Session opened.
// The same routes release the gift alone (`releaseExpiredGift`).

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * RELEASE AN EVENT BOOKING WHOSE CHECKOUT RAN OUT UNPAID.
 *
 * The same release as `releaseUnpaidBooking` (services/events.ts), which undoes a
 * booking Stripe would not open a Session for: the seats and their `pending`
 * money are DELETED, not cancelled, because nobody paid, nobody was emailed and
 * nobody is on the list. A cancelled ticket is a place somebody really had. The
 * whole booking goes, a comped place inside it and a gift added to it included,
 * for that function's reasons; and one audit line is the only record left.
 *
 * 🛑 IT TOUCHES NOTHING SETTLED. Every contribution the Session carried must
 * still be `pending`, checked once to decide and again under a row lock inside
 * the delete, so a payment that settled in between wins and this does nothing.
 * By Stripe's rules that cannot happen for one Session (an expired Session never
 * completes), so the lock is for the rule rather than the race.
 *
 * IDEMPOTENT. A redelivered event, or the sweep arriving after the webhook, finds
 * the rows already gone and returns 0.
 *
 * Returns how many PLACES came back: seats still booked when it ran, not ones
 * staff had already cancelled.
 */
export async function releaseExpiredBooking(
  contributionIds: readonly string[],
  opts: {
    sessionId: string | null;
    /** Which route found it. Recorded, so a run of sweep releases says the
     *  webhook is not arriving. `cancel` is the buyer coming back from Stripe
     *  unpaid, who is looking at the event page and is sent no email. */
    via: "webhook" | "sweep" | "cancel";
  },
): Promise<number> {
  // Off a webhook payload: strings Harbour minted, but a non-UUID would throw in
  // Postgres rather than match nothing.
  const ids = [...new Set(contributionIds.filter((id) => UUID_RE.test(id)))];
  if (ids.length === 0) return 0;
  const rows = await db
    .select({ id: contributions.id, type: contributions.type, status: contributions.status, amountPennies: contributions.amountPennies, metadata: contributions.metadata, memberId: contributions.memberId })
    .from(contributions)
    .where(inArray(contributions.id, ids));
  const ticket = rows.find((r) => r.type === "event_ticket");
  // No place in the Session: a gift on a free or comped place, or already
  // released (no rows at all), which the gift's own release also answers 0.
  if (!ticket) return releaseExpiredGift(rows, opts);
  if (rows.some((r) => r.status !== "pending")) {
    console.warn(`[seat-hold] ${opts.via}: not releasing booking ${ticket.id}; part of it is no longer pending`);
    return 0;
  }
  const rowIds = rows.map((r) => r.id);

  // Their personal Zoom links must not outlive the seats. Before the delete,
  // because it reads the ticket rows, and outside the transaction, because it
  // calls Zoom. Best-effort and dormant-safe, as in `releaseUnpaidBooking`.
  const seats = await db.select({ id: eventTickets.id }).from(eventTickets).where(eq(eventTickets.contributionId, ticket.id));
  const { revokeTicketRegistration } = await import("./event-zoom.js");
  for (const seat of seats) await revokeTicketRegistration(seat.id);

  const gone = await db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: contributions.id, status: contributions.status })
      .from(contributions)
      .where(inArray(contributions.id, rowIds))
      .for("update");
    if (locked.length !== rowIds.length || locked.some((r) => r.status !== "pending")) return null;
    // Seats first: `contribution_id` is ON DELETE SET NULL, so the other order
    // would detach the seats it is about to remove. A Gift Aid declaration on the
    // gift goes with it (ON DELETE CASCADE): a declaration for a donation nobody
    // made must never be filed.
    const gone = await tx.delete(eventTickets).where(eq(eventTickets.contributionId, ticket.id)).returning({ id: eventTickets.id, cancelledAt: eventTickets.cancelledAt });
    await tx.delete(contributions).where(inArray(contributions.id, rowIds));
    return gone;
  });
  // Somebody else got there first: a concurrent redelivery, or a settlement.
  if (gone === null) return 0;
  const released = gone.length;
  // 🛑 A PLACE STAFF CANCELLED CAME BACK WHEN THEY CANCELLED IT. Cancelling a
  // booking that is still on Stripe's page closes the page (`expireOpenCheckout`),
  // and this is where that lands: the unpaid rows go as any other, but the
  // waiting list heard about the place at the cancel, and the booker must not
  // be asked "still want to come?" about a booking the Society called off.
  const returned = gone.filter((seat) => seat.cancelledAt == null).length;

  const { eventId: rawEventId, ticket: ticketLabel } = ticket.metadata ?? {};
  const eventId = typeof rawEventId === "string" && UUID_RE.test(rawEventId) ? rawEventId : null;
  const [ev] = eventId ? await db.select({ title: events.title, slug: events.slug }).from(events).where(eq(events.id, eventId)).limit(1) : [];
  await recordAudit({
    actor: null,
    action: "event.booking_hold_expired",
    subjectLabel: ev?.title ?? null,
    // The event and the ticket, never the booker, as with the verb beside it.
    detail: { eventId, slug: ev?.slug ?? null, ticket: typeof ticketLabel === "string" ? ticketLabel : null, places: released, via: opts.via, sessionId: opts.sessionId },
  });

  // The places are back on sale. Whoever is waiting for one hears first, and
  // the person who let the hold run out gets one "still want to come?". Both
  // best-effort: the release has happened whatever the mail does, and a
  // webhook must not fail over an email.
  if (eventId && returned > 0) {
    try {
      const { offerReturnedPlaces } = await import("./event-waiting-list.js");
      await offerReturnedPlaces(eventId, returned);
      if (ticket.memberId && opts.via !== "cancel") await sendHoldExpiredEmail(ticket.memberId, eventId, ticket.id);
    } catch (err) {
      console.warn(`[seat-hold] released booking ${ticket.id}; the emails after it failed —`, err instanceof Error ? err.message : err);
    }
  }
  return returned;
}

/**
 * A GIFT ADDED TO A FREE OR COMPED PLACE, WHOSE SESSION RAN OUT UNPAID.
 *
 * The place is not in the Session: it cost nothing, and it was confirmed when
 * Stripe opened the page (api/events/[id]/book.ts), so it stays. The gift goes,
 * as a gift on a paid place goes with its booking: DELETED, not cancelled,
 * because nobody paid, and a Gift Aid declaration on it goes too (ON DELETE
 * CASCADE). One audit line is the record. Nobody is emailed.
 *
 * Only `pending` donations that name an event; anything else in the list (a
 * gift from the Donate page, a row already settled) leaves it all alone.
 * Checked again under a row lock, so a payment that settled in between wins.
 *
 * Returns 0: no place came back.
 */
async function releaseExpiredGift(
  rows: { id: string; type: string; status: string; amountPennies: number; metadata: Record<string, unknown> | null }[],
  opts: { sessionId: string | null; via: "webhook" | "sweep" | "cancel" },
): Promise<number> {
  const gifts = rows.filter((r) => r.type === "donation" && typeof r.metadata?.eventId === "string");
  if (gifts.length === 0 || gifts.length !== rows.length) return 0;
  if (gifts.some((r) => r.status !== "pending")) {
    console.warn(`[seat-hold] ${opts.via}: not releasing gift ${gifts[0]!.id}; it is no longer pending`);
    return 0;
  }
  const ids = gifts.map((r) => r.id);
  const gone = await db.transaction(async (tx) => {
    const locked = await tx.select({ status: contributions.status }).from(contributions).where(inArray(contributions.id, ids)).for("update");
    if (locked.length !== ids.length || locked.some((r) => r.status !== "pending")) return 0;
    return (await tx.delete(contributions).where(inArray(contributions.id, ids)).returning({ id: contributions.id })).length;
  });
  if (gone === 0) return 0;

  const rawEventId = gifts[0]!.metadata?.eventId;
  const eventId = typeof rawEventId === "string" && UUID_RE.test(rawEventId) ? rawEventId : null;
  const [ev] = eventId ? await db.select({ title: events.title, slug: events.slug }).from(events).where(eq(events.id, eventId)).limit(1) : [];
  await recordAudit({
    actor: null,
    action: "event.booking_gift_expired",
    subjectLabel: ev?.title ?? null,
    // The event and the amount, never the giver, as with the place's verb.
    detail: { eventId, slug: ev?.slug ?? null, amountPennies: gifts.reduce((sum, g) => sum + g.amountPennies, 0), via: opts.via, sessionId: opts.sessionId },
  });
  return 0;
}

/**
 * THE BUYER CAME BACK FROM STRIPE WITHOUT PAYING, through its back link (the
 * Session's `cancel_url`), so the places go back now rather than when the hold
 * runs out. Until then the event page would read the held place as theirs.
 *
 * 🛑 THE SESSION IS CLOSED FIRST, AND ONLY A CLOSED ONE IS RELEASED. The
 * browser's own back button returns to Stripe's page, so releasing a booking
 * whose Session is still open would let the buyer pay for a place that is no
 * longer theirs. If Stripe will not expire it (paid in the last seconds, or
 * Stripe unreachable), nothing is released and the hold runs its course.
 *
 * The ticket's money id is the only credential, as the cancel URL carries it.
 * It is minted per booking, reaches nobody but the booker's browser, and
 * releases nothing but an unpaid hold they can make again. It must also name
 * this event, so a URL cannot be pointed at another one.
 *
 * Returns how many places came back.
 */
export async function releaseAbandonedCheckout(eventId: string, ticketContributionId: string): Promise<number> {
  if (!UUID_RE.test(eventId) || !UUID_RE.test(ticketContributionId) || !isStripeConfigured()) return 0;
  const [c] = await db
    .select({ type: contributions.type, status: contributions.status, metadata: contributions.metadata })
    .from(contributions)
    .where(eq(contributions.id, ticketContributionId))
    .limit(1);
  if (!c || c.type !== "event_ticket" || c.status !== "pending" || c.metadata?.eventId !== eventId) return 0;
  const sessionId = c.metadata?.checkoutSessionId;
  if (typeof sessionId !== "string") return 0;
  let session: Stripe.Checkout.Session;
  try {
    session = await getStripe().checkout.sessions.expire(sessionId);
  } catch (err) {
    console.warn(`[seat-hold] could not close ${sessionId} for a buyer who came back unpaid; the hold runs its course —`, err instanceof Error ? err.message : err);
    return 0;
  }
  if (session.status !== "expired") return 0;
  // The Session's own list of what it carried (a gift too), read the way the
  // webhook reads it, as the sweep does.
  const plan = planSettlement({ type: "checkout.session.expired", data: { object: session } } as unknown as Stripe.Event);
  const ids = plan.kind === "release_expired_booking" && plan.contributionIds.includes(ticketContributionId) ? plan.contributionIds : [ticketContributionId];
  return releaseExpiredBooking(ids, { sessionId, via: "cancel" });
}

/** The email category "still want to come?" needs consent under: Events, the
 *  one the reminder to book goes out under (lib/email-prefs.ts). */
const HOLD_EXPIRED_CATEGORY = "event-reminders" as const;

/**
 * "STILL WANT TO COME?" — ONE email to the person whose hold ran out unpaid.
 *
 * 🛑 ONLY WITH THEIR CONSENT, AND IT IS THE REMINDER TO BOOK'S CONSENT. Nobody
 * asked for this email: it encourages a purchase, which is marketing, so it
 * goes through the same gate as every campaign and the event reminder
 * (`consentingPerson`, services/campaigns.ts): marketing consent on, the Events
 * category not turned off, the address not suppressed, the record not archived.
 * It carries that category's unsubscribe footer. A guest who booked without an
 * account never gave marketing consent (`findOrCreatePerson` records none), so
 * a guest never gets it.
 *
 * ONCE PER BOOKING, twice over: it runs only after `releaseExpiredBooking` has
 * deleted the rows, which a redelivery or the sweep cannot do twice, and the
 * send is claimed on the booking's id first, the once-only shape the booking
 * confirmation uses, so even a second call finds the first.
 *
 * Nothing is sent when it would be untrue or useless: the event has started,
 * been cancelled, closed or unpublished, or they already hold a place at it
 * (they came back and booked again while the hold was running).
 */
export async function sendHoldExpiredEmail(memberId: string, eventId: string, ticketContributionId: string): Promise<boolean> {
  const ev = await loadEventForEmail(eventId);
  if (!ev || !ev.published || ev.cancelled || eventSaleOver(ev, new Date())) return false;
  const [open] = await db.select({ bookingOpen: events.bookingOpen }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!open?.bookingOpen) return false;
  const { ownTicketsFor } = await import("./events.js");
  if ((await ownTicketsFor(eventId, memberId, { countHolds: true })).count > 0) return false;
  const { consentingPerson, consentingButListed } = await import("./campaigns.js");
  const to = await consentingPerson(memberId, HOLD_EXPIRED_CATEGORY);
  const once = `booking-hold-expired:${ticketContributionId}`;
  const notSent = { one: "A booking email couldn’t be sent", many: "Booking emails couldn’t be sent" };
  if (!to) {
    // The list is one of that gate's own conditions, so it never reaches SES.
    if (await consentingButListed(memberId, HOLD_EXPIRED_CATEGORY)) {
      const { resolveSystemEmail } = await import("./system-emails.js");
      const { subject } = await resolveSystemEmail("booking-hold-expired", { vars: { event_title: ev.title } });
      await tellStaffMissed("refused", notSent, [{ memberId, subject, once }]);
    }
    return false;
  }

  const online = ev.format === "online" || ev.format === "hybrid";
  const opts = {
    vars: {
      first_name: to.first,
      event_title: ev.title,
      event_when: eventWhen(ev.startsAt, ev.endsAt),
      where: ev.venue ?? (online ? "Online" : "To be confirmed"),
    },
    ctaUrl: `${baseUrl()}/events/${ev.slug}#event-booking-panel`,
    footerLinks: marketingFooterLinks(memberId, HOLD_EXPIRED_CATEGORY),
  };
  // The claim first, then the send (services/email-claim.ts), so one booking is
  // one email; one that did not go is queued again (services/email-resend.ts).
  const { resolveSystemEmail } = await import("./system-emails.js");
  const { subject } = await resolveSystemEmail("booking-hold-expired", opts);
  const claim = await claimEmail({ memberId, kind: "booking-hold-expired", subject, externalRef: once });
  if (!claim) return false;
  const { outcome } = await sendClaimedOrQueue({
    claimId: claim,
    to: to.email,
    key: "booking-hold-expired",
    opts,
    missed: (s) => ({ memberId, subject: s, once }),
    refused: notSent,
    unconfirmed: { one: "A booking email is not confirmed as sent", many: "Booking emails are not confirmed as sent" },
  });
  if (outcome === "refused") await tellStaffMissed("refused", notSent, [{ memberId, subject, once }]);
  return outcome === "sent";
}

/**
 * THE DAILY BACKSTOP: release held places whose `checkout.session.expired`
 * never arrived (an endpoint not yet subscribed to it, or down for longer than
 * Stripe's retries).
 *
 * 🛑 IT MUST NEVER RELEASE A BOOKING SOMEBODY PAID FOR, AND AGE ALONE CANNOT
 * PROMISE THAT. A buyer can pay in the hold's last minute and the
 * `checkout.session.completed` that settles it can arrive days later: Stripe
 * retries a failed delivery for up to three days. A sweep that went by the
 * clock would delete that booking first, and the late settlement would then
 * find no rows: money taken, no seat, nothing anywhere saying so.
 *
 * So it ASKS STRIPE. Each candidate carries the id of the Session holding it
 * (services/stripe.ts records it), and only a Session Stripe reports as
 * `expired` is released: an expired Session can never complete, so there is
 * no late payment left to race. `open` is left for tomorrow's run.
 *
 * A Session that is `complete` and `paid` is settled here, from Stripe's own
 * record, as `checkout.session.completed` would have settled it: a webhook
 * endpoint that is wrong for longer than Stripe's three days of retries would
 * otherwise leave every paid booking pending for ever, unconfirmed and missing
 * from Sales. The settlement is idempotent, so a webhook arriving after it
 * changes nothing. `complete` but not yet `paid` (Stripe: "Payment processing
 * may still be in progress") waits for another day.
 *
 * A candidate with no Session recorded, or one this Stripe account has never
 * heard of, cannot be asked about, so it waits until no payment could still
 * arrive for it (SEAT_HOLD_UNTRACKED_DAYS).
 *
 * Candidates are only looked at once the hold plus a margin has passed, so the
 * sweep is not asking about bookings the webhook is about to deal with anyway.
 *
 * A gift on a free or comped place is a candidate of its own, by the Session
 * recorded on it, and is asked about the same way: released once Stripe says
 * expired, settled once it says paid. A gift on a PAID place has no Session of
 * its own on record and is left to its ticket, whose release or settlement
 * takes the gift with it.
 *
 * Dormant until Stripe is live: without keys no paid booking can be taken, and
 * there is nobody to ask.
 */
export async function sweepExpiredSeatHolds(now: Date = new Date()): Promise<{ stripeLive: boolean; checked: number; released: number; settled: number }> {
  if (!isStripeConfigured()) return { stripeLive: false, checked: 0, released: 0, settled: 0 };
  const cutoff = new Date(now.getTime() - (EVENT_SEAT_HOLD_MINUTES + SEAT_HOLD_SWEEP_MARGIN_MINUTES) * MINUTE);
  const untrackedCutoff = new Date(now.getTime() - SEAT_HOLD_UNTRACKED_DAYS * DAY);
  const bookingGift = and(
    eq(contributions.type, "donation"),
    sql`${contributions.metadata}->>'eventId' is not null`,
    sql`${contributions.metadata}->>'checkoutSessionId' is not null`,
  );
  const candidates = await db
    .select({ id: contributions.id, metadata: contributions.metadata, createdAt: contributions.createdAt })
    .from(contributions)
    .where(and(or(eq(contributions.type, "event_ticket"), bookingGift), eq(contributions.status, "pending"), lt(contributions.createdAt, cutoff)));

  let released = 0;
  let settled = 0;
  for (const c of candidates) {
    const recorded = c.metadata?.checkoutSessionId;
    const sessionId = typeof recorded === "string" ? recorded : null;
    const verdict = await sweepVerdict(c.id, sessionId, c.createdAt < untrackedCutoff);
    if (verdict?.release) released += await releaseExpiredBooking(verdict.release, { sessionId, via: "sweep" });
    if (verdict?.settle) {
      try {
        settled += (await applySettlement(verdict.settle)).changed;
      } catch (err) {
        if (!(err instanceof RefundReadFailed)) throw err;
        settled += err.changed;
        console.error("[seat-hold] sweep:", err.message);
      }
    }
  }
  if (released > 0) console.info(`[seat-hold] sweep released ${released} unpaid event place(s); checkout.session.expired is not arriving for them.`);
  if (settled > 0) console.warn(`[seat-hold] sweep settled ${settled} paid event booking(s); checkout.session.completed is not arriving for them. Check the webhook endpoint.`);
  return { stripeLive: true, checked: candidates.length, released, settled };
}

/**
 * What to do with one candidate (a ticket, or a free place's gift): release
 * these contributions, settle the payment Stripe holds for it, or null to
 * leave it. Stripe's answer decides; see `sweepExpiredSeatHolds`.
 */
async function sweepVerdict(candidateId: string, sessionId: string | null, pastUntrackedWait: boolean): Promise<{ release?: string[]; settle?: Settlement } | null> {
  if (!sessionId) return pastUntrackedWait ? { release: [candidateId] } : null;
  let session: Stripe.Checkout.Session;
  try {
    session = await getStripe().checkout.sessions.retrieve(sessionId);
  } catch (err) {
    // A Session this account has never heard of (the keys changed since it was
    // opened) can no more be asked about than a missing id.
    if (err instanceof Stripe.errors.StripeError && err.code === "resource_missing") return pastUntrackedWait ? { release: [candidateId] } : null;
    // Anything else is Stripe having a bad minute: tomorrow's run asks again.
    console.warn(`[seat-hold] sweep could not ask Stripe about ${sessionId}; leaving it for the next run —`, err instanceof Error ? err.message : err);
    return null;
  }
  if (session.status === "complete") {
    // Releasing here is the one thing that must never happen. Paid: settled
    // the way the webhook would, from the same Session, so the gift it carried
    // settles too. Not yet paid: the payment is still on its way.
    if (session.payment_status === "paid") {
      const plan = planSettlement({ type: "checkout.session.completed", data: { object: session } } as unknown as Stripe.Event);
      if (plan.kind === "settle_contribution" && plan.contributionId === candidateId) return { settle: plan };
    }
    console.warn(`[seat-hold] ${sessionId} is complete but its booking is still pending; waiting for checkout.session.completed`);
    return null;
  }
  if (session.status !== "expired") return null;
  // The Session's own list of what it carried (the gift too), read the way the
  // webhook reads it. Our own row is always released, whatever the metadata says.
  const plan = planSettlement({ type: "checkout.session.expired", data: { object: session } } as unknown as Stripe.Event);
  return { release: plan.kind === "release_expired_booking" && plan.contributionIds.includes(candidateId) ? plan.contributionIds : [candidateId] };
}
