import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * THE 30-MINUTE HOLD ON A PAID EVENT PLACE, AND WHAT GIVES IT BACK.
 *
 * 🛑 `bookEvent` writes the seats and their `pending` money before the buyer
 * reaches Stripe's card page, and the places count counts every seat that is
 * not cancelled. Without a release, somebody who closed the tab would keep
 * their places for ever. So the place is held for 30 minutes and then given
 * back: on `checkout.session.expired`, and by a sweep of event tickets.
 *
 * Nothing here reaches Stripe. `checkout.sessions.create` records what it was
 * asked for (the params ARE the subject, as in stripe-checkout-live), and
 * `retrieve` answers from a map a test fills, which is how the sweep's question
 * to Stripe is put to it.
 */
class FakeStripeError extends Error {
  type = "invalid_request_error";
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

type SessionParams = {
  mode?: string;
  client_reference_id?: string;
  metadata?: Record<string, string>;
  expires_at?: number;
  custom_text?: { submit?: { message?: string } };
  success_url?: string;
  cancel_url?: string;
  line_items?: { price_data: { currency: string; unit_amount: number } }[];
};
/** What Stripe reports a Session charged: its lines' sum, as `amount_total`. */
const chargedBy = (p: SessionParams) => ({
  amount_total: (p.line_items ?? []).reduce((n, l) => n + l.price_data.unit_amount, 0),
  currency: p.line_items?.[0]?.price_data.currency ?? "gbp",
});
const created: SessionParams[] = [];
/** What `retrieve` answers, by Session id: a status, or an error to throw.
 *  `complete` is a Session whose payment is still processing; `paid` is a
 *  `complete` Session whose money has arrived. */
const stripeSays = new Map<string, "open" | "complete" | "paid" | "expired" | Error>();
const retrieved: string[] = [];
/** Sessions `expire` was asked to close, and the ones it refuses. */
const expired: string[] = [];
const expireRefuses = new Set<string>();
let nextRefundReadFails = false;

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: FakeStripeError };
    // A single failed refund lookup must not stop the rest of a sweep.
    paymentIntents = {
      retrieve: async () => {
        if (nextRefundReadFails) {
          nextRefundReadFails = false;
          throw new Error("Stripe refund lookup unavailable");
        }
        return { latest_charge: { amount_refunded: 0 } };
      },
    };
    checkout = {
      sessions: {
        create: async (params: SessionParams) => {
          created.push(params);
          return { id: `cs_test_${created.length}`, url: `https://checkout.stripe.test/${created.length}` };
        },
        retrieve: async (id: string) => {
          retrieved.push(id);
          const answer = stripeSays.get(id);
          if (answer instanceof Error) throw answer;
          if (!answer) throw new FakeStripeError(`No such checkout.session: '${id}'`, "resource_missing");
          const params = created[Number(id.replace("cs_test_", "")) - 1]!;
          const paid = answer === "paid";
          return {
            id,
            object: "checkout.session",
            mode: params.mode,
            status: paid ? "complete" : answer,
            payment_status: paid ? "paid" : "unpaid",
            payment_intent: paid ? `pi_${id}` : null,
            client_reference_id: params.client_reference_id,
            metadata: params.metadata,
            ...chargedBy(params),
          };
        },
        expire: async (id: string) => {
          expired.push(id);
          if (expireRefuses.has(id)) throw new FakeStripeError("Only Checkout Sessions with a status of `open` can be expired.");
          const params = created[Number(id.replace("cs_test_", "")) - 1]!;
          return { id, object: "checkout.session", mode: params.mode, status: "expired", client_reference_id: params.client_reference_id, metadata: params.metadata };
        },
      },
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe.skipIf(!hasDb)("the 30-minute hold on a paid event place (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let events: typeof import("../../src/services/events.js");
  let seatHold: typeof import("../../src/services/event-seat-hold.js");
  let bookRoute: typeof import("../../src/pages/api/events/[id]/book.js");
  let returnRoute: typeof import("../../src/pages/api/events/[id]/checkout-return.js");
  let n = 0;

  beforeAll(async () => {
    // Captured at module scope in services/stripe.ts, so stubbed before the first
    // import. Without it `bookEvent` refuses a paid booking `payments_not_live`
    // and the sweep is dormant, and every test here passes proving nothing.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    events = await import("../../src/services/events.js");
    seatHold = await import("../../src/services/event-seat-hold.js");
    bookRoute = await import("../../src/pages/api/events/[id]/book.js");
    returnRoute = await import("../../src/pages/api/events/[id]/checkout-return.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    created.length = 0;
    retrieved.length = 0;
    stripeSays.clear();
    expired.length = 0;
    expireRefuses.clear();
    nextRefundReadFails = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function paidEvent(opts: { capacity?: number; startsAt?: Date } = {}) {
    const [ev] = await db
      .insert(schema.events)
      .values({
        title: "Existential Perspectives on Loss",
        slug: `loss-${n++}-${Date.now()}`,
        startsAt: opts.startsAt ?? new Date(Date.now() + 7 * DAY),
        published: true,
        bookingOpen: true,
        donationsEnabled: true,
        capacity: opts.capacity ?? null,
      })
      .returning();
    await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: 4500, audience: "public", position: 0 });
    return ev!;
  }

  /** Book through the real route, as the island does. */
  async function book(eventId: string, body: Record<string, unknown> = {}) {
    const res = await bookRoute.POST({
      params: { id: eventId },
      request: new Request(`http://localhost/api/events/${eventId}/book`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticketLabel: "Standard", attendeeName: "Ruth Calder", attendeeEmail: `ruth-${n++}@example.org`, ...body }),
      }),
      locals: {},
      redirect: (to: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: to } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
    return (await res.json()) as { ok?: boolean; reason?: string; checkoutUrl?: string; contributionId?: string; donationContributionId?: string | null; ticketIds?: string[] };
  }

  /** What Stripe sends when the Session's hold runs out, built from what was
   *  actually sent to it: the metadata is the half that matters. */
  function expiredEvent(sessionIndex: number, status: "expired" | "complete" = "expired"): Stripe.Event {
    const p = created[sessionIndex]!;
    return {
      type: "checkout.session.expired",
      data: { object: { id: `cs_test_${sessionIndex + 1}`, object: "checkout.session", mode: p.mode, status, client_reference_id: p.client_reference_id, metadata: p.metadata } },
    } as unknown as Stripe.Event;
  }
  function completedEvent(sessionIndex: number): Stripe.Event {
    const p = created[sessionIndex]!;
    return {
      type: "checkout.session.completed",
      data: {
        object: { id: `cs_test_${sessionIndex + 1}`, mode: p.mode, status: "complete", payment_status: "paid", payment_intent: `pi_${sessionIndex + 1}`, client_reference_id: p.client_reference_id, metadata: p.metadata, ...chargedBy(p) },
      },
    } as unknown as Stripe.Event;
  }
  const deliver = (event: Stripe.Event) => stripe.applySettlement(stripe.planSettlement(event));

  const tickets = () => db.select().from(schema.eventTickets);
  const money = () => db.select().from(schema.contributions);
  const holdAudit = () => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.booking_hold_expired"));
  /** Make a booking look as old as a test needs: the sweep goes by `created_at`. */
  const age = (contributionId: string, ms: number) => db.update(schema.contributions).set({ createdAt: new Date(Date.now() - ms) }).where(eq(schema.contributions.id, contributionId));

  // ── opening the Session ────────────────────────────────────────────────────

  describe("the Session an event booking opens", () => {
    it("expires after the hold and says until when, in UK time, when the clocks go back inside it", async () => {
      // 01:45 BST on 25 Oct 2026; the clocks go back at 02:00 BST, so the hold
      // ends at 01:16 GMT. Only Date is faked: the database keeps real time.
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-25T00:45:00Z") });
      const ev = await paidEvent({ startsAt: new Date("2026-11-01T18:00:00Z") });

      const res = await book(ev.id);

      expect(res.checkoutUrl).toBe("https://checkout.stripe.test/1");
      expect(created[0]!.expires_at).toBe(Date.parse("2026-10-25T01:16:00Z") / 1000);
      expect(created[0]!.custom_text).toEqual({ submit: { message: "Your place is held until 01:16" } });
    });

    it("says BST in summer", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-07-01T13:00:30Z") });
      const ev = await paidEvent({ startsAt: new Date("2026-07-08T18:00:00Z") });
      await book(ev.id);
      expect(created[0]!.custom_text?.submit?.message).toBe("Your place is held until 14:32");
    });

    it("holds a ticket with a gift the same way, and records the Session on the ticket's money", async () => {
      const ev = await paidEvent();
      const res = await book(ev.id, { donationPennies: 1000 });

      expect(created[0]!.metadata?.alsoContributionIds, "the combined Session").toBe(res.donationContributionId);
      expect(created[0]!.expires_at).toBeGreaterThan(Date.now() / 1000 + 30 * 60);
      const [ticketMoney] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, res.contributionId!));
      expect(ticketMoney!.metadata).toMatchObject({ eventId: ev.id, checkoutSessionId: "cs_test_1" });
    });

    it("leaves a donation's, a journal purchase's and a fee's Session at Stripe's 24 hours", async () => {
      for (const type of ["donation", "article_purchase", "registration_fee"] as const) {
        const [c] = await db.insert(schema.contributions).values({ type, amountPennies: 2500, status: "pending" }).returning();
        await stripe.createContributionCheckout(c!.id, { successUrl: "https://harbour.test/ok", cancelUrl: "https://harbour.test/no" });
      }
      expect(created).toHaveLength(3);
      for (const p of created) {
        expect(p.expires_at).toBeUndefined();
        expect(p.custom_text).toBeUndefined();
      }
    });
  });

  // ── the webhook ────────────────────────────────────────────────────────────

  describe("checkout.session.expired", () => {
    it("gives the places back: seats, the ticket's money and the gift all gone, with one audit line", async () => {
      const ev = await paidEvent({ capacity: 3 });
      await book(ev.id, { donationPennies: 1000 });
      expect(await events.ticketCountFor(ev.id)).toBe(1);

      const result = await deliver(expiredEvent(0));

      expect(result).toEqual({ applied: "release_expired_booking", changed: 1 });
      expect(await tickets()).toHaveLength(0);
      expect(await money(), "the ticket AND the gift").toHaveLength(0);
      expect(await events.ticketCountFor(ev.id)).toBe(0);
      const audit = await holdAudit();
      expect(audit).toHaveLength(1);
      expect(audit[0]!.subjectLabel).toBe("Existential Perspectives on Loss");
      expect(audit[0]!.detail).toMatchObject({ eventId: ev.id, ticket: "Standard", places: 1, via: "webhook", sessionId: "cs_test_1" });
    });

    it("frees the LAST place for the next person", async () => {
      const ev = await paidEvent({ capacity: 1 });
      await book(ev.id);
      expect((await book(ev.id)).reason, "the abandoned checkout is holding the room").toBe("full");

      await deliver(expiredEvent(0));

      const next = await book(ev.id);
      expect(next.ok).toBe(true);
      expect(next.checkoutUrl).toBeTruthy();
    });

    it("is a no-op when delivered again, and when delivered twice at once", async () => {
      const ev = await paidEvent();
      await book(ev.id);

      const [a, b] = await Promise.all([deliver(expiredEvent(0)), deliver(expiredEvent(0))]);
      expect(a.changed + b.changed, "one place came back, once").toBe(1);
      expect((await deliver(expiredEvent(0))).changed).toBe(0);
      expect(await holdAudit()).toHaveLength(1);
    });

    it("never touches a booking that was paid", async () => {
      const ev = await paidEvent();
      const res = await book(ev.id, { donationPennies: 1000 });
      await deliver(completedEvent(0));

      // Stripe does not send both for one Session. If a payload ever claims to,
      // or an expiry arrives for money that settled by any route, nothing moves.
      expect((await deliver(expiredEvent(0))).changed).toBe(0);
      expect((await deliver(expiredEvent(0, "complete"))).applied).toBe("ignore");
      expect(await seatHold.releaseExpiredBooking([res.contributionId!, res.donationContributionId!], { sessionId: "cs_test_1", via: "webhook" })).toBe(0);

      expect(await tickets()).toHaveLength(1);
      expect((await money()).map((c) => c.status)).toEqual(["succeeded", "succeeded"]);
      expect(await holdAudit()).toHaveLength(0);
    });

    it("leaves an expired donation alone", async () => {
      const [gift] = await db.insert(schema.contributions).values({ type: "donation", amountPennies: 2500, status: "pending" }).returning();
      await stripe.createContributionCheckout(gift!.id, { successUrl: "https://harbour.test/ok", cancelUrl: "https://harbour.test/no" });

      expect((await deliver(expiredEvent(0))).applied).toBe("ignore");
      expect(await money()).toHaveLength(1);
    });
  });

  // ── the daily sweep ────────────────────────────────────────────────────────

  describe("the daily sweep", () => {
    it("releases a booking Stripe says expired, once it is past the hold and the margin", async () => {
      const ev = await paidEvent();
      const res = await book(ev.id, { donationPennies: 1000 });
      await age(res.contributionId!, 3 * HOUR);
      stripeSays.set("cs_test_1", "expired");

      expect(await seatHold.sweepExpiredSeatHolds()).toEqual({ stripeLive: true, checked: 1, released: 1, settled: 0 });
      expect(await tickets()).toHaveLength(0);
      expect(await money(), "the gift the Session carried goes too").toHaveLength(0);
      expect((await holdAudit())[0]!.detail).toMatchObject({ via: "sweep", sessionId: "cs_test_1" });
    });

    it("does not even ask about a booking still inside the hold and margin", async () => {
      const ev = await paidEvent();
      const res = await book(ev.id);
      await age(res.contributionId!, 2 * HOUR);
      stripeSays.set("cs_test_1", "expired");

      expect((await seatHold.sweepExpiredSeatHolds()).checked).toBe(0);
      expect(retrieved).toHaveLength(0);
      expect(await tickets()).toHaveLength(1);
    });

    it("🛑 never races a late checkout.session.completed: a Session Stripe says is complete keeps its places", async () => {
      // The buyer paid in the hold's last minute and the settlement is stuck in
      // Stripe's retries. Going by age, the sweep would delete the booking and
      // the late settlement would find nothing: money taken, no seat.
      const ev = await paidEvent();
      const res = await book(ev.id);
      await age(res.contributionId!, 26 * HOUR);
      stripeSays.set("cs_test_1", "complete");

      expect(await seatHold.sweepExpiredSeatHolds()).toMatchObject({ released: 0, settled: 0 });
      expect(await tickets()).toHaveLength(1);
      expect((await money())[0]!.status, "still processing at Stripe: left for the settlement").toBe("pending");

      await deliver(completedEvent(0));
      const [paid] = await money();
      expect(paid!.status, "the late settlement still finds its booking").toBe("succeeded");
      expect(await tickets()).toHaveLength(1);
    });

    // A webhook endpoint wrong for longer than Stripe's retries: nothing else
    // would ever settle the booking, so it would stay pending for ever.
    it("settles a booking Stripe says was paid, with the gift it carried, and a late webhook changes nothing", async () => {
      const ev = await paidEvent();
      const res = await book(ev.id, { donationPennies: 1000 });
      await age(res.contributionId!, 26 * HOUR);
      stripeSays.set("cs_test_1", "paid");

      expect(await seatHold.sweepExpiredSeatHolds()).toMatchObject({ released: 0, settled: 1 });
      const rows = await money();
      expect(rows.map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
      expect(rows.find((r) => r.id === res.contributionId)!.stripePaymentIntentId).toBe("pi_cs_test_1");
      expect(await tickets()).toHaveLength(1);

      expect((await deliver(completedEvent(0))).changed).toBe(0);
      expect((await seatHold.sweepExpiredSeatHolds()).checked, "settled, so no longer a candidate").toBe(0);
    });

    it("continues settling other paid bookings after a refund lookup fails", async () => {
      const ev = await paidEvent();
      const first = await book(ev.id);
      const second = await book(ev.id);
      await age(first.contributionId!, 26 * HOUR);
      await age(second.contributionId!, 26 * HOUR);
      stripeSays.set("cs_test_1", "paid");
      stripeSays.set("cs_test_2", "paid");
      // Fail whichever refund lookup the sweep reaches first, regardless of row order.
      nextRefundReadFails = true;

      expect(await seatHold.sweepExpiredSeatHolds()).toMatchObject({ stripeLive: true, checked: 2, released: 0, settled: 2 });
      expect(nextRefundReadFails).toBe(false);
      expect(retrieved).toHaveLength(2);
      expect(await tickets()).toHaveLength(2);
      const rows = await money();
      expect(rows.map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
      expect(rows.find((r) => r.id === first.contributionId)!.stripePaymentIntentId).toBe("pi_cs_test_1");
      expect(rows.find((r) => r.id === second.contributionId)!.stripePaymentIntentId).toBe("pi_cs_test_2");
      expect(await seatHold.sweepExpiredSeatHolds()).toMatchObject({ checked: 0, settled: 0 });
    });

    it("leaves a Session Stripe says is still open (one from before the hold) for another day", async () => {
      const ev = await paidEvent();
      const res = await book(ev.id);
      await age(res.contributionId!, 5 * HOUR);
      stripeSays.set("cs_test_1", "open");

      expect((await seatHold.sweepExpiredSeatHolds()).released).toBe(0);
      expect(await tickets()).toHaveLength(1);
    });

    it("leaves everything when Stripe cannot be asked, and asks again next time", async () => {
      const ev = await paidEvent();
      const res = await book(ev.id);
      await age(res.contributionId!, 8 * DAY);
      stripeSays.set("cs_test_1", new FakeStripeError("Stripe is having a bad night", "api_error"));

      expect((await seatHold.sweepExpiredSeatHolds()).released).toBe(0);
      expect(await tickets()).toHaveLength(1);
    });

    it("waits a week for a booking it cannot ask Stripe about", async () => {
      // No Session recorded (the one write after Stripe answered failed, or a
      // booking from before the hold), or one this account has never heard of:
      // released only once no payment could still arrive for it.
      const ev = await paidEvent();
      const untracked = await book(ev.id);
      await db.update(schema.contributions).set({ metadata: { eventId: ev.id, ticket: "Standard", quantity: 1 } }).where(eq(schema.contributions.id, untracked.contributionId!));
      const unknown = await book(ev.id);
      stripeSays.delete("cs_test_2"); // resource_missing

      await age(untracked.contributionId!, 3 * DAY);
      await age(unknown.contributionId!, 3 * DAY);
      expect((await seatHold.sweepExpiredSeatHolds()).released).toBe(0);
      expect(await tickets()).toHaveLength(2);

      await age(untracked.contributionId!, 8 * DAY);
      await age(unknown.contributionId!, 8 * DAY);
      expect((await seatHold.sweepExpiredSeatHolds()).released).toBe(2);
      expect(await tickets()).toHaveLength(0);
    });

    it("never looks at a booking that was paid or was free", async () => {
      const ev = await paidEvent();
      const res = await book(ev.id);
      await deliver(completedEvent(0));
      await age(res.contributionId!, 30 * DAY);

      expect((await seatHold.sweepExpiredSeatHolds()).checked).toBe(0);
      expect(retrieved).toHaveLength(0);
    });
  });
  // ── a gift on a free place ─────────────────────────────────────────────────

  describe("a gift added to a free place", () => {
    /** A free event that asks for gifts: the place costs nothing, so the
     *  Session carries the gift alone. A committee comp is the same shape. */
    async function freeEvent() {
      const ev = await paidEvent();
      await db.update(schema.eventTicketTypes).set({ pricePennies: 0 }).where(eq(schema.eventTicketTypes.eventId, ev.id));
      return ev;
    }
    const giftAudit = () => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "event.booking_gift_expired"));

    it("opens a Session for the gift that names the event, and records it on the gift", async () => {
      const ev = await freeEvent();
      const res = await book(ev.id, { donationPennies: 1000 });

      expect(created[0]!.metadata).toEqual({ contributionId: res.donationContributionId, contributionType: "donation", eventId: ev.id });
      expect(created[0]!.expires_at, "no place held, so Stripe's own 24 hours").toBeUndefined();
      const gift = (await money()).find((r) => r.id === res.donationContributionId)!;
      expect(gift.metadata).toMatchObject({ eventId: ev.id, checkoutSessionId: "cs_test_1" });
    });

    it("checkout.session.expired takes the unpaid gift and leaves the place, which cost nothing", async () => {
      const ev = await freeEvent();
      const res = await book(ev.id, { donationPennies: 1000 });

      await deliver(expiredEvent(0));
      expect((await money()).map((r) => [r.id, r.status])).toEqual([[res.contributionId, "succeeded"]]);
      expect(await tickets(), "the free place stands").toHaveLength(1);
      expect(await holdAudit()).toHaveLength(0);
      const [line] = await giftAudit();
      expect(line!.detail).toMatchObject({ eventId: ev.id, amountPennies: 1000, via: "webhook", sessionId: "cs_test_1" });

      await deliver(expiredEvent(0));
      expect(await giftAudit(), "a redelivery finds nothing to release").toHaveLength(1);
    });

    it("never takes a gift that was paid", async () => {
      const ev = await freeEvent();
      const res = await book(ev.id, { donationPennies: 1000 });
      await deliver(completedEvent(0));

      expect(await seatHold.releaseExpiredBooking([res.donationContributionId!], { sessionId: "cs_test_1", via: "webhook" })).toBe(0);
      expect((await money()).map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
      expect(await giftAudit()).toHaveLength(0);
    });

    it("the daily sweep releases it once Stripe says expired, and settles it once Stripe says paid", async () => {
      const ev = await freeEvent();
      const abandoned = await book(ev.id, { donationPennies: 1000 });
      const paidLate = await book(ev.id, { donationPennies: 2500 });
      await age(abandoned.donationContributionId!, 26 * HOUR);
      await age(paidLate.donationContributionId!, 26 * HOUR);
      stripeSays.set("cs_test_1", "expired");
      stripeSays.set("cs_test_2", "paid");

      expect(await seatHold.sweepExpiredSeatHolds()).toMatchObject({ checked: 2, released: 0, settled: 1 });
      const gifts = (await money()).filter((r) => r.type === "donation");
      expect(gifts.map((g) => [g.id, g.status])).toEqual([[paidLate.donationContributionId, "succeeded"]]);
      expect(await tickets(), "both free places stand").toHaveLength(2);
      expect((await giftAudit())[0]!.detail).toMatchObject({ via: "sweep", sessionId: "cs_test_1" });
    });

    it("leaves a gift on a PAID place to its ticket", async () => {
      const ev = await paidEvent();
      const res = await book(ev.id, { donationPennies: 1000 });
      await age(res.contributionId!, 26 * HOUR);
      await age(res.donationContributionId!, 26 * HOUR);
      stripeSays.set("cs_test_1", "expired");

      expect(await seatHold.sweepExpiredSeatHolds()).toMatchObject({ checked: 1, released: 1 });
      expect(await money(), "the ticket's release took the gift").toHaveLength(0);
      expect(await giftAudit()).toHaveLength(0);
    });
  });

  // ── coming back from Stripe ────────────────────────────────────────────────

  describe("coming back from Stripe", () => {
    /** A paid event with a members' rate, and a member to book it. */
    async function memberRateEvent() {
      const ev = await paidEvent();
      await db.insert(schema.eventTicketTypes).values({ eventId: ev.id, label: "Member", pricePennies: 3000, audience: "members", position: 1 });
      const [m] = await db.insert(schema.members).values({ email: `ruth.calder${n++}@example.org`, firstName: "Ruth", lastName: "Calder" }).returning();
      const [tier] = await db.insert(schema.membershipTiers).values({ slug: `full-${n++}`, name: "Full", pricePennies: 12000, billingInterval: "year" }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
      return { ev, actor: { id: m!.id, role: "member" as const } };
    }

    async function bookAs(actor: { id: string; role: "member" }, eventId: string, ticketLabel: string) {
      const res = await bookRoute.POST({
        params: { id: eventId },
        request: new Request(`http://localhost/api/events/${eventId}/book`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticketLabel }) }),
        locals: { actor },
        redirect: (to: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: to } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any);
      return (await res.json()) as { ok?: boolean; reason?: string; contributionId?: string };
    }

    /** Follow a return address Stripe was given, as the browser does. */
    async function returnTo(address: string) {
      const url = new URL(address);
      const id = url.pathname.split("/")[3]!;
      const res = await returnRoute.GET({
        params: { id },
        url,
        redirect: (to: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: to } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any);
      return res.headers.get("location");
    }

    it("a paid booking comes back to the event's own booking panel, saying booked", async () => {
      const ev = await paidEvent();
      await book(ev.id);

      expect(created[0]!.success_url).toBe(`http://localhost/api/events/${ev.id}/checkout-return?paid=1`);
      expect(await returnTo(created[0]!.success_url!)).toBe(`/events/${ev.slug}?booked=1#event-booking-panel`);
    });

    it("🛑 a member who backs out of Stripe gets the member rate back at once, and nothing reads as bought", async () => {
      const { ev, actor } = await memberRateEvent();
      const held = await bookAs(actor, ev.id, "Member");
      expect(held.ok).toBe(true);

      // While the hold stands, the place is held, not bought.
      expect(await events.holdsMemberRate(ev.id, actor.id)).toBe(false);
      expect((await events.ownTicketsFor(ev.id, actor.id)).count).toBe(0);
      expect(await events.ticketCountFor(ev.id), "the hold still takes a place").toBe(1);

      // Stripe's back link: the Session is closed, then the places released.
      expect(created[0]!.cancel_url).toBe(`http://localhost/api/events/${ev.id}/checkout-return?cancelled=${held.contributionId}`);
      expect(await returnTo(created[0]!.cancel_url!)).toBe(`/events/${ev.slug}#event-booking-panel`);
      expect(expired).toEqual(["cs_test_1"]);
      expect(await tickets()).toHaveLength(0);
      expect((await holdAudit())[0]!.detail).toMatchObject({ via: "cancel", sessionId: "cs_test_1" });

      // And they can book the member rate again.
      expect((await bookAs(actor, ev.id, "Member")).ok).toBe(true);
    });

    it("a second member-rate press while the first is unpaid closes its Session and books afresh", async () => {
      const { ev, actor } = await memberRateEvent();
      expect((await bookAs(actor, ev.id, "Member")).ok).toBe(true);
      stripeSays.set("cs_test_1", "open");

      expect((await bookAs(actor, ev.id, "Member")).ok).toBe(true);
      expect(expired).toContain("cs_test_1");
      expect((await tickets()).filter((t) => t.ticketType === "Member")).toHaveLength(1);
    });

    it("a second member-rate press is told they already have the place when the first was paid", async () => {
      const { ev, actor } = await memberRateEvent();
      expect((await bookAs(actor, ev.id, "Member")).ok).toBe(true);
      stripeSays.set("cs_test_1", "paid");

      expect(await bookAs(actor, ev.id, "Member")).toMatchObject({ ok: false, reason: "already_booked" });
    });

    it("a second member-rate press is refused payment_unavailable when Stripe cannot say", async () => {
      const { ev, actor } = await memberRateEvent();
      expect((await bookAs(actor, ev.id, "Member")).ok).toBe(true);
      stripeSays.set("cs_test_1", new Error("Stripe is down"));

      expect(await bookAs(actor, ev.id, "Member")).toMatchObject({ ok: false, reason: "payment_unavailable" });
      expect(await tickets()).toHaveLength(1);
    });

    it("keeps the hold when Stripe will not close the Session", async () => {
      const ev = await paidEvent();
      const res = await book(ev.id);
      expireRefuses.add("cs_test_1");

      expect(await returnTo(created[0]!.cancel_url!)).toBe(`/events/${ev.slug}#event-booking-panel`);
      expect(await tickets()).toHaveLength(1);
      const [ticketMoney] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, res.contributionId!));
      expect(ticketMoney!.status).toBe("pending");
    });

    it("releases nothing through another event's address", async () => {
      const ev = await paidEvent();
      const other = await paidEvent();
      const res = await book(ev.id);

      expect(await returnTo(`http://localhost/api/events/${other.id}/checkout-return?cancelled=${res.contributionId}`)).toBe(`/events/${other.slug}#event-booking-panel`);
      expect(expired).toEqual([]);
      expect(await tickets()).toHaveLength(1);
    });
  });
});
