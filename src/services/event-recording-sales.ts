import { and, countDistinct, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { contributions, eventRecordingTickets, eventRecordings, events, eventTickets } from "../db/schema/index.js";
import { eventSaleOver } from "../lib/event-attendance.js";
import { UUID_RE } from "../lib/ids.js";
import { DEFAULT_RECORDING_MEMBER_PRICE_PENNIES, DEFAULT_RECORDING_PRICE_PENNIES, MAX_RECORDING_PRICE_PENNIES, MIN_RECORDING_CHARGE_PENNIES, recordingPriceFor, type RecordingOffer } from "../lib/recording-sale.js";
import { recordAudit } from "./audit.js";
import { ServiceError, type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";
import { canWatchAny } from "./event-recordings.js";
import { isCurrentMember } from "./membership-check.js";
import { closeEarlierCheckout, isStripeConfigured } from "./stripe.js";

// Selling an event's recording: staff press "Sell this recording" and the event
// has an offer (two prices on `events`, null = not on sale); a buyer pays and
// holds an `event_recording_tickets` row, which is access to the "People who
// booked" recordings and nothing more (services/event-recordings.ts reads it
// beside a booked place).
//
// 🛑 NOT AN `event_tickets` ROW, ON PURPOSE. A place carries attendance, CPD
// certificates, reminders, the feedback email, a Zoom registration and a
// capacity count; a recording has none of them, and a row in that table would
// have to be filtered out of every one. Here none of them can see it.
//
// On sale from when the event ends (`eventSaleOver`); a recording ticket is
// refunded in Stripe by the office as any one-off payment is, and never cancels
// like a place.

const asOffer = (e: { recordingPricePennies: number | null; recordingMemberPricePennies: number | null }): RecordingOffer | null =>
  e.recordingPricePennies == null ? null : { pricePennies: e.recordingPricePennies, memberPricePennies: e.recordingMemberPricePennies ?? e.recordingPricePennies };

/** The event's offer, or null when its recording is not on sale. */
export async function getRecordingOffer(eventId: string): Promise<RecordingOffer | null> {
  if (!UUID_RE.test(eventId)) return null;
  const [e] = await db.select({ recordingPricePennies: events.recordingPricePennies, recordingMemberPricePennies: events.recordingMemberPricePennies }).from(events).where(eq(events.id, eventId)).limit(1);
  return e ? asOffer(e) : null;
}

export type RecordingSaleState = {
  offer: RecordingOffer | null;
  /** The event has a recording only its bookers may watch: the one a sale unlocks.
   *  Without one there is nothing to sell. */
  canSell: boolean;
  /** Paid recording tickets so far. */
  sold: number;
};

/** How many people would be left with nothing to watch: recording tickets paid
 *  and not refunded, and payments still pending. An erased buyer has no record
 *  left and isn't counted; one who bought on two records since merged is one. */
export async function recordingBuyerCount(eventId: string, on: DbOrTx = db): Promise<number> {
  const [row] = await on
    .select({ n: countDistinct(eventRecordingTickets.memberId) })
    .from(eventRecordingTickets)
    .innerJoin(contributions, eq(contributions.id, eventRecordingTickets.contributionId))
    .where(and(eq(eventRecordingTickets.eventId, eventId), inArray(contributions.status, ["succeeded", "pending"])));
  return row?.n ?? 0;
}

/** What the Recordings section shows. Events (read). */
export async function recordingSaleState(actor: Actor, eventId: string): Promise<RecordingSaleState> {
  if (!UUID_RE.test(eventId)) return { offer: null, canSell: false, sold: 0 };
  await assertEventAccess(actor, eventId, "read");
  const offer = await getRecordingOffer(eventId);
  const [booked] = await db.select({ id: eventRecordings.id }).from(eventRecordings).where(and(eq(eventRecordings.eventId, eventId), eq(eventRecordings.visibility, "booked"))).limit(1);
  const sold = await db
    .select({ id: eventRecordingTickets.id })
    .from(eventRecordingTickets)
    .innerJoin(contributions, eq(contributions.id, eventRecordingTickets.contributionId))
    .where(and(eq(eventRecordingTickets.eventId, eventId), eq(contributions.status, "succeeded")));
  return { offer, canSell: booked != null, sold: sold.length };
}

const cleanPrice = (v: unknown, what: string): number => {
  const n = typeof v === "number" ? Math.round(v) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > MAX_RECORDING_PRICE_PENNIES) throw new ServiceError("invalid", `${what} must be between £0 and £${MAX_RECORDING_PRICE_PENNIES / 100}.`);
  // Stripe will not open a Checkout Session under 30p: a price of 1p to 29p
  // would fail every buyer's payment.
  if (n > 0 && n < MIN_RECORDING_CHARGE_PENNIES) throw new ServiceError("invalid", `${what} must be £0 or at least £0.30.`);
  return n;
};

async function audit(actor: Actor, eventId: string, what: string, extra: Record<string, unknown> = {}): Promise<void> {
  const [ev] = await db.select({ title: events.title }).from(events).where(eq(events.id, eventId)).limit(1);
  await recordAudit({ actor, action: "event.recordings_changed", subjectLabel: ev?.title ?? null, detail: { eventId, change: what, ...extra } });
}

/** The one click: put the event's recording on sale at the default prices.
 *  Events (edit). Pressing it again changes nothing. */
export async function sellRecording(actor: Actor, eventId: string): Promise<RecordingOffer> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "Event not found");
  await assertEventAccess(actor, eventId, "write");
  const state = await recordingSaleState(actor, eventId);
  if (state.offer) return state.offer;
  if (!state.canSell) throw new ServiceError("invalid", "Add a recording for people who booked first.");
  const offer = { pricePennies: DEFAULT_RECORDING_PRICE_PENNIES, memberPricePennies: DEFAULT_RECORDING_MEMBER_PRICE_PENNIES };
  await db.update(events).set({ recordingPricePennies: offer.pricePennies, recordingMemberPricePennies: offer.memberPricePennies }).where(eq(events.id, eventId));
  await audit(actor, eventId, "recording put on sale", { ...offer });
  return offer;
}

/** Change an offered recording's two prices. Events (edit). */
export async function setRecordingPrices(actor: Actor, eventId: string, input: { pricePennies: unknown; memberPricePennies: unknown }): Promise<RecordingOffer> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "Event not found");
  await assertEventAccess(actor, eventId, "write");
  if (!(await getRecordingOffer(eventId))) throw new ServiceError("invalid", "This recording is not on sale.");
  const offer = { pricePennies: cleanPrice(input.pricePennies, "The price"), memberPricePennies: cleanPrice(input.memberPricePennies, "The member price") };
  if (offer.memberPricePennies > offer.pricePennies) throw new ServiceError("invalid", "The member price can’t be more than the price.");
  await db.update(events).set({ recordingPricePennies: offer.pricePennies, recordingMemberPricePennies: offer.memberPricePennies }).where(eq(events.id, eventId));
  await audit(actor, eventId, "recording prices changed", { ...offer });
  return offer;
}

/** Take the recording off sale. Whoever bought it keeps watching. Events (edit). */
export async function stopSellingRecording(actor: Actor, eventId: string): Promise<{ ok: true }> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "Event not found");
  await assertEventAccess(actor, eventId, "write");
  await db.update(events).set({ recordingPricePennies: null, recordingMemberPricePennies: null }).where(eq(events.id, eventId));
  await audit(actor, eventId, "recording taken off sale");
  return { ok: true };
}

/** Does this person hold a paid recording ticket for the event? */
export async function holdsRecordingTicket(memberId: string | null | undefined, eventId: string): Promise<boolean> {
  if (!memberId || !UUID_RE.test(eventId)) return false;
  const [row] = await db
    .select({ id: eventRecordingTickets.id })
    .from(eventRecordingTickets)
    .innerJoin(contributions, eq(contributions.id, eventRecordingTickets.contributionId))
    .where(and(eq(eventRecordingTickets.eventId, eventId), eq(eventRecordingTickets.memberId, memberId), eq(contributions.status, "succeeded")))
    .limit(1);
  return row != null;
}

/** Where this person's recording purchase stands: `held` (paid, settled),
 *  `pending` (a purchase made and not yet settled: Stripe's page open, or the
 *  webhook not landed) or `none`. */
export async function recordingPurchaseState(memberId: string | null | undefined, eventId: string): Promise<"held" | "pending" | "none"> {
  if (!memberId || !UUID_RE.test(eventId)) return "none";
  const rows = await db
    .select({ status: contributions.status })
    .from(eventRecordingTickets)
    .innerJoin(contributions, eq(contributions.id, eventRecordingTickets.contributionId))
    .where(and(eq(eventRecordingTickets.eventId, eventId), eq(eventRecordingTickets.memberId, memberId)));
  if (rows.some((r) => r.status === "succeeded")) return "held";
  return rows.some((r) => r.status === "pending") ? "pending" : "none";
}

/** What a buyer sees on the event page after it: the offer, with the price they
 *  would pay, or null when there is nothing to buy (not on sale, not over yet,
 *  or they already have access). */
export async function recordingOfferFor(actor: Actor, event: { id: string; startsAt: Date; endsAt: Date | null; cancelled?: boolean; memberOnly?: boolean }, now: Date = new Date()): Promise<{ pricePennies: number; standardPennies: number; memberPennies: number; isMember: boolean } | null> {
  if (event.cancelled || !eventSaleOver(event, now)) return null;
  const offer = await getRecordingOffer(event.id);
  if (!offer) return null;
  const isMember = await isCurrentMember(actor);
  // A members' event sells its recording to current members only.
  if (event.memberOnly && !isMember) return null;
  if (actor?.id && (await holdsRecordingTicket(actor.id, event.id))) return null;
  return { pricePennies: recordingPriceFor(offer, isMember), standardPennies: offer.pricePennies, memberPennies: Math.min(offer.memberPricePennies, offer.pricePennies), isMember };
}

export type RecordingBookResult =
  | { ok: true; free: boolean; chargeablePennies: number; contributionId: string; title: string }
  | { ok: false; reason: "not_found" | "not_on_sale" | "already_has_access" | "sign_in" | "members_only" | "unavailable" | "payments_not_live" };

/**
 * Buy an event's recording. SIGNED IN ONLY: the recording opens for the person
 * who bought it, and a guest with no login could never open it (a place's
 * "People who booked" recordings are watched signed in, too). One contribution
 * (type event_ticket, `metadata.recording`) and one recording-ticket row,
 * written together; a free one settles at once, a paid one waits for the
 * webhook, and an unpaid one goes with its contribution (ON DELETE CASCADE)
 * when the hold lapses, as a place does (services/event-seat-hold.ts).
 */
export async function bookRecording(actor: Actor, eventId: string, now: Date = new Date()): Promise<RecordingBookResult> {
  if (!UUID_RE.test(eventId)) return { ok: false, reason: "not_found" };
  const [ev] = await db.select().from(events).where(and(eq(events.id, eventId), eq(events.published, true))).limit(1);
  if (!ev) return { ok: false, reason: "not_found" };
  const memberId = actor?.id ?? null;
  if (!memberId) return { ok: false, reason: "sign_in" };
  const offer = asOffer(ev);
  if (ev.cancelledAt || !offer || !eventSaleOver(ev, now)) return { ok: false, reason: "not_on_sale" };
  const [unlocks] = await db.select({ id: eventRecordings.id }).from(eventRecordings).where(and(eq(eventRecordings.eventId, eventId), eq(eventRecordings.visibility, "booked"))).limit(1);
  if (!unlocks) return { ok: false, reason: "not_on_sale" };

  const isMember = await isCurrentMember(actor);
  // A members' event sells its recording to current members only.
  if (ev.memberOnly && !isMember) return { ok: false, reason: "members_only" };
  const price = recordingPriceFor(offer, isMember);
  if (price > 0 && !isStripeConfigured()) return { ok: false, reason: "payments_not_live" };

  // 🛑 ONE PURCHASE AT A TIME PER PERSON AND EVENT, under an advisory lock on
  // the pair: two presses (a second tab, Back then Buy) queue here, and the
  // second finds the first. The earlier pending purchase's Stripe page is
  // closed first, as for a journal purchase (`closeEarlierCheckout`): paid, it
  // is settled and nothing more is sold; clear, the line is reused for this
  // press; unknown, nobody is charged twice on a guess.
  const written = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`recording:${eventId}:${memberId}`}, 0))`);
    const pending = await tx
      .select({ id: contributions.id })
      .from(eventRecordingTickets)
      .innerJoin(contributions, eq(contributions.id, eventRecordingTickets.contributionId))
      .where(and(eq(eventRecordingTickets.eventId, eventId), eq(eventRecordingTickets.memberId, memberId), eq(contributions.status, "pending")));
    // Their pending line is REUSED, not deleted, whatever Stripe says of its
    // page: a page Harbour never kept the id of may still be paid, and its
    // payment must find a ledger line (a second payment on it is refunded,
    // `refundSecondPayment`).
    let reuse: string | null = null;
    for (const p of pending) {
      const earlier = await closeEarlierCheckout(p.id);
      if (earlier === "paid") return "already_has_access" as const;
      if (earlier === "unknown") return "unavailable" as const;
      reuse ??= p.id;
    }
    // A delete under way holds the row (`deleteEvent`): wait for it here, so a
    // purchase that loses finds no event, before anything is written or paid.
    // Taken after Stripe has answered, so no lock on the event waits on it.
    const [still] = await tx.select({ id: events.id }).from(events).where(and(eq(events.id, eventId), eq(events.published, true))).for("key share");
    if (!still) return "not_found" as const;
    // Holds a live place (their own, or one they paid for: the rule
    // `bookedEventIds` opens recordings by) or has bought it already.
    const [place] = await tx
      .select({ id: eventTickets.id })
      .from(eventTickets)
      .leftJoin(contributions, eq(contributions.id, eventTickets.contributionId))
      .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt), or(eq(eventTickets.memberId, memberId), eq(contributions.memberId, memberId))))
      .limit(1);
    const [bought] = await tx
      .select({ id: eventRecordingTickets.id })
      .from(eventRecordingTickets)
      .innerJoin(contributions, eq(contributions.id, eventRecordingTickets.contributionId))
      .where(and(eq(eventRecordingTickets.eventId, eventId), eq(eventRecordingTickets.memberId, memberId), eq(contributions.status, "succeeded")))
      .limit(1);
    if (place || bought) return "already_has_access" as const;
    if (reuse) {
      // The price follows the offer while unpaid, as a journal line follows Settings.
      await tx.update(contributions).set({ amountPennies: price, status: price > 0 ? "pending" : "succeeded" }).where(eq(contributions.id, reuse));
      await tx.update(eventRecordingTickets).set({ pricePennies: price }).where(eq(eventRecordingTickets.contributionId, reuse));
      return reuse;
    }
    const [c] = await tx
      .insert(contributions)
      .values({
        memberId,
        type: "event_ticket",
        amountPennies: price,
        status: price > 0 ? "pending" : "succeeded",
        metadata: { eventId, ticket: "Recording", recording: true },
      })
      .returning({ id: contributions.id });
    await tx.insert(eventRecordingTickets).values({ eventId, memberId, contributionId: c!.id, pricePennies: price });
    return c!.id;
  });
  if (written === "not_found" || written === "already_has_access" || written === "unavailable") return { ok: false, reason: written };
  return { ok: true, free: price === 0, chargeablePennies: price, contributionId: written, title: ev.title };
}

/** Undo a recording purchase whose payment could never be started: its
 *  contribution goes, and the ticket row with it. Pending ones only. */
export async function releaseUnpaidRecording(contributionId: string): Promise<void> {
  if (!UUID_RE.test(contributionId)) return;
  await db.delete(contributions).where(and(eq(contributions.id, contributionId), eq(contributions.status, "pending")));
}

export type OwnRecording = { eventId: string; slug: string; title: string; boughtOn: Date; pricePennies: number; /** On the site, with a recording this person may watch. */ watchable: boolean };

/** The recordings this person has bought, newest first: their /account list. */
export async function ownRecordingTickets(actor: Actor): Promise<OwnRecording[]> {
  if (!actor?.id) return [];
  const rows = await db
    .select({ eventId: events.id, slug: events.slug, title: events.title, boughtOn: eventRecordingTickets.createdAt, pricePennies: eventRecordingTickets.pricePennies, onSite: events.published })
    .from(eventRecordingTickets)
    .innerJoin(contributions, eq(contributions.id, eventRecordingTickets.contributionId))
    .innerJoin(events, eq(events.id, eventRecordingTickets.eventId))
    .where(and(eq(eventRecordingTickets.memberId, actor.id), eq(contributions.status, "succeeded")))
    .orderBy(desc(eventRecordingTickets.createdAt));
  return Promise.all(rows.map(async ({ onSite, ...r }) => ({ ...r, watchable: onSite && (await canWatchAny(actor, r.eventId)) })));
}
