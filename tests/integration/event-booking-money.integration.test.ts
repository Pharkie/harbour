import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * A BOOKING'S MONEY, FROM THE PAYMENT TO THE REFUND.
 *
 * Four rules for one booking's money end to end, each pinned here against the
 * shape a booking has: ONE payment, with its place (or, on an older booking of
 * several, every place) pointing at it, and a gift as its own row paid by the
 * same payment intent.
 *
 *  - the event's Money rail and the Events report count that one payment once,
 *    not once per seat (three places at £45 must not take "£405");
 *  - cancelling a booking with a gift gives back the place's money and leaves
 *    the gift given, never refunding the whole payment while the gift stays
 *    `succeeded` with its Gift Aid;
 *  - cancelling ONE place of a booking for three refunds that place's share;
 *  - cancelling while the buyer is on Stripe's page closes the page, so a
 *    cancelled place cannot still be paid for.
 *
 * Nothing reaches Stripe. `refunds.create` answers with the amount it was asked
 * for, as Stripe does, and records what it was asked; `checkout.sessions`
 * records what was opened and what was expired.
 */
class FakeStripeError extends Error {
  type = "invalid_request_error";
}

type SessionParams = { mode?: string; client_reference_id?: string; metadata?: Record<string, string> };
const created: SessionParams[] = [];
const expired: string[] = [];
const refunds: { payment_intent?: string; amount?: number }[] = [];
/** Stripe refuses the next refunds while set (a dispute, an empty balance). */
let refuse = false;
/** Stripe answers the next refunds with a 5xx while set: made or not, unknown. */
let silent = false;

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: FakeStripeError };
    // Settlement asks what is already refunded on the charge: nothing here.
    paymentIntents = { retrieve: async () => ({ latest_charge: { amount_refunded: 0 } }) };
    checkout = {
      sessions: {
        create: async (params: SessionParams) => {
          created.push(params);
          return { id: `cs_test_${created.length}`, url: `https://checkout.stripe.test/${created.length}` };
        },
        expire: async (id: string) => {
          expired.push(id);
          return { id, status: "expired" };
        },
      },
    };
    refunds = {
      create: async (params: { payment_intent?: string; amount?: number }) => {
        if (refuse) throw Object.assign(new FakeStripeError("This charge has been disputed."), { type: "StripeInvalidRequestError" });
        if (silent) throw Object.assign(new FakeStripeError("An error occurred with Stripe."), { type: "StripeAPIError" });
        refunds.push(params);
        return { id: `re_test_${refunds.length}`, amount: params.amount };
      },
    };
  }
  return { default: FakeStripe };
});

// Email live at the boundary only, so the cancellation emails render for real
// and the tests can read what each person was told about their money.
type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

const hasDb = await testDbAvailable();
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!hasDb)("a booking's money, from payment to refund (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let events: typeof import("../../src/services/events.js");
  let money: typeof import("../../src/services/event-money.js");
  let reports: typeof import("../../src/services/reports.js");
  let bookRoute: typeof import("../../src/pages/api/events/[id]/book.js");
  let n = 0;

  const admin = { id: "00000000-0000-0000-0000-00000000b0a1", role: "superadmin" as const };

  beforeAll(async () => {
    // Before the first import: services/stripe.ts reads the key into a
    // module-level const, and without it a paid booking is refused outright.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    events = await import("../../src/services/events.js");
    money = await import("../../src/services/event-money.js");
    reports = await import("../../src/services/reports.js");
    bookRoute = await import("../../src/pages/api/events/[id]/book.js");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    created.length = 0;
    expired.length = 0;
    refunds.length = 0;
    silent = false;
    refuse = false;
    sent.length = 0;
    // A real member row: cancelling and refunding write audit lines naming the actor.
    await db.insert(schema.members).values({ id: admin.id, email: `office-${n++}@example.org`, firstName: "Ada", lastName: "Office" });
  });

  async function paidEvent() {
    const [ev] = await db
      .insert(schema.events)
      .values({
        title: "Existential Perspectives on Loss",
        slug: `loss-${n++}-${Date.now()}`,
        startsAt: new Date(Date.now() + 7 * DAY),
        published: true,
        bookingOpen: true,
        donationsEnabled: true,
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
    const out = (await res.json()) as { ok?: boolean; reason?: string; contributionId?: string; donationContributionId?: string | null; ticketIds?: string[] };
    expect(out.ok, out.reason).toBe(true);
    return out as { contributionId: string; donationContributionId: string | null; ticketIds: string[] };
  }

  /** Stripe says it was paid: one payment intent for the booking and its gift. */
  async function pay(b: { contributionId: string; donationContributionId: string | null }) {
    const paymentIntentId = `pi_test_${n++}`;
    await stripe.applySettlement({
      kind: "settle_contribution",
      contributionId: b.contributionId,
      ...(b.donationContributionId ? { alsoContributionIds: [b.donationContributionId] } : {}),
      paymentIntentId,
      invoiceId: null,
      customerEmail: null,
      customerName: null,
    });
    return paymentIntentId;
  }

  /** An older booking of several places, as the release before one place per
   *  booking wrote it: one pending payment, a place each pointing at it with
   *  its own price, the first place the payer's. `bookEvent` takes one place;
   *  these must still count and refund right. */
  async function severalPlaces(eventId: string, places: { pricePennies: number; label?: string; memberId?: string | null }[], opts: { payerId?: string; donationPennies?: number } = {}) {
    const payerId = opts.payerId ?? (await db.insert(schema.members).values({ email: `ruth-${n++}@example.org`, firstName: "Ruth", lastName: "Calder", filingState: "contact" }).returning())[0]!.id;
    const amountPennies = places.reduce((sum, p) => sum + p.pricePennies, 0);
    const [c] = await db
      .insert(schema.contributions)
      .values({ memberId: payerId, type: "event_ticket", amountPennies, status: "pending", metadata: { eventId, ticket: places[0]!.label ?? "Standard", quantity: places.length } })
      .returning();
    const [d] = opts.donationPennies
      ? await db.insert(schema.contributions).values({ memberId: payerId, type: "donation", amountPennies: opts.donationPennies, status: "pending", metadata: { fund: "general", eventId } }).returning()
      : [];
    const seats = await db
      .insert(schema.eventTickets)
      .values(places.map((p, i) => ({ eventId, memberId: p.memberId === undefined ? (i === 0 ? payerId : null) : p.memberId, contributionId: c!.id, ticketType: p.label ?? "Standard", pricePennies: p.pricePennies })))
      .returning({ id: schema.eventTickets.id });
    return { contributionId: c!.id, donationContributionId: d?.id ?? null, ticketIds: seats.map((t) => t.id) };
  }
  const threeStandard = [{ pricePennies: 4500 }, { pricePennies: 4500 }, { pricePennies: 4500 }];

  const row = async (id: string) => (await db.select().from(schema.contributions).where(eq(schema.contributions.id, id)))[0]!;
  const eventsReportNet = async (eventId: string) => {
    const table = await reports.runReport(admin, "events", { period: { from: "2000-01-01", to: "2099-12-31" } });
    const r = table.rows.find((x) => (x.drill?.params as { id?: string } | undefined)?.id === eventId);
    return r?.cells[4];
  };

  // ── Counting ───────────────────────────────────────────────────────────────

  it("counts a booking for three places as ONE payment, on the Money rail and in the Events report", async () => {
    const ev = await paidEvent();
    const b = await severalPlaces(ev.id, threeStandard);
    await pay(b);

    const m = await money.getEventMoney(admin, ev.id);
    expect(m.booked).toBe(3);
    // Not three rows of £135 and "Taken £405".
    expect(m.payments.filter((p) => p.kind === "ticket")).toHaveLength(1);
    expect(m.takenPennies).toBe(13500);
    expect(await eventsReportNet(ev.id)).toBe(13500);
  });

  it("counts a ticket WordPress sold by the event it names, once, beside Harbour's own", async () => {
    const ev = await paidEvent();
    const b = await book(ev.id);
    await pay(b);
    // As the payments import writes them: the money and the event, never a place.
    await db.insert(schema.contributions).values([
      {
        type: "event_ticket",
        amountPennies: 9000,
        status: "succeeded",
        refundAmountPennies: 4500,
        createdAt: new Date("2025-03-01T12:00:00Z"),
        metadata: { wpItemId: "5001", wpOrderId: "4001", wpEventId: "900", eventId: ev.id, quantity: 2, donorName: "Sam Stranger" },
      },
      { type: "event_ticket", amountPennies: 2500, status: "succeeded", metadata: { wpItemId: "5002", wpOrderId: "4002", wpEventId: "901", wpEventTitle: "Retired Seminar" } },
    ]);

    const m = await money.getEventMoney(admin, ev.id);
    expect(m.booked).toBe(1);
    // Harbour's own ticket carries the event in its metadata too, and is still one row.
    expect(m.payments.map((p) => [p.kind, p.amountPennies, p.refundedPennies, p.who])).toEqual([
      ["ticket", 4500, null, "Ruth Calder"],
      ["ticket", 9000, 4500, "Sam Stranger"],
    ]);
    expect(m.takenPennies).toBe(4500 + 4500);
    expect(await eventsReportNet(ev.id)).toBe(4500 + 4500);
  });

  // ── A ticket WordPress sold, seated by the payments import ─────────────────

  /** As the payments import writes a line for an event after the freeze: the
   *  ledger row (`wpItemId`, Stripe or by hand) and a seat a place, keyed by
   *  `source_ref`, the first the payer's. */
  async function wpSeated(eventId: string, opts: { places: number; source: "stripe" | "manual"; item: string }) {
    const payerId = (await db.insert(schema.members).values({ email: `wp-${n++}@example.org`, firstName: "Wanda", lastName: "Press", filingState: "contact" }).returning())[0]!.id;
    const intent = opts.source === "stripe" ? `pi_wp_${n++}` : null;
    const [c] = await db
      .insert(schema.contributions)
      .values({
        memberId: payerId,
        type: "event_ticket",
        amountPennies: 4500 * opts.places,
        status: "succeeded",
        source: opts.source,
        stripePaymentIntentId: intent,
        metadata: { wpItemId: opts.item, wpOrderId: "1", eventId, quantity: opts.places },
      })
      .returning();
    const seats = await db
      .insert(schema.eventTickets)
      .values(Array.from({ length: opts.places }, (_, i) => ({ eventId, memberId: i === 0 ? payerId : null, contributionId: c!.id, ticketType: "Standard", pricePennies: 4500, sourceRef: `wp:item:${opts.item}:${i + 1}` })))
      .returning({ id: schema.eventTickets.id });
    return { contributionId: c!.id, intent, ticketIds: seats.map((t) => t.id) };
  }

  it("counts an imported seat's money and places once, in the Events report, on the Money rail and in the places", async () => {
    const ev = await paidEvent();
    await wpSeated(ev.id, { places: 2, source: "stripe", item: "9001" });
    const m = await money.getEventMoney(admin, ev.id);
    expect(m.booked).toBe(2);
    expect(m.wpPlaces).toBe(0);
    expect(m.payments.filter((p) => p.kind === "ticket")).toHaveLength(1);
    expect(m.takenPennies).toBe(9000);
    expect(await eventsReportNet(ev.id)).toBe(9000);
  });

  it("cancelling an imported Stripe seat refunds that place's share through Stripe", async () => {
    const ev = await paidEvent();
    const b = await wpSeated(ev.id, { places: 1, source: "stripe", item: "9002" });
    expect(await events.cancelTicket(admin, b.ticketIds[0]!)).toMatchObject({ ok: true, refunded: true });
    expect(refunds).toEqual([expect.objectContaining({ payment_intent: b.intent, amount: 4500 })]);
    expect(await row(b.contributionId)).toMatchObject({ status: "refunded", refundAmountPennies: 4500 });
  });

  it("cancelling an imported seat paid by hand asks Stripe for nothing", async () => {
    const ev = await paidEvent();
    const b = await wpSeated(ev.id, { places: 1, source: "manual", item: "9003" });
    expect(await events.cancelTicket(admin, b.ticketIds[0]!)).toMatchObject({ ok: true, refunded: false });
    expect(refunds).toEqual([]);
  });

  it("cancelling one place of an imported line of three refunds that place's share only", async () => {
    const ev = await paidEvent();
    const b = await wpSeated(ev.id, { places: 3, source: "stripe", item: "9004" });
    expect(await events.cancelTicket(admin, b.ticketIds[1]!)).toMatchObject({ ok: true, refunded: true });
    expect(refunds.map((r) => r.amount)).toEqual([4500]);
    expect(await row(b.contributionId)).toMatchObject({ status: "succeeded", refundAmountPennies: 4500 });
    expect((await money.getEventMoney(admin, ev.id)).booked).toBe(2);
  });

  // ── Cancelling a booking with a gift ──────────────────────────────────────

  it("cancelling a booking gives back the place's money and leaves the gift given", async () => {
    const ev = await paidEvent();
    const b = await book(ev.id, { donationPennies: 1000 });
    const intent = await pay(b);

    const res = await events.cancelTicket(admin, b.ticketIds[0]!);
    expect(res).toMatchObject({ ok: true, refunded: true });

    // Stripe is told the amount: the £45 place, not the £55 payment.
    expect(refunds).toEqual([expect.objectContaining({ payment_intent: intent, amount: 4500 })]);
    expect(await row(b.contributionId)).toMatchObject({ status: "refunded", refundAmountPennies: 4500 });

    // And the charge.refunded that follows leaves the gift alone: it is still
    // a gift, so Gift Aid on it is still right.
    await stripe.applySettlement({ kind: "record_refund", paymentIntentId: intent, refundedPennies: 4500, refundId: "re_test_1" });
    expect(await row(b.donationContributionId!)).toMatchObject({ status: "succeeded", refundAmountPennies: null, refundedAt: null });
    expect(await row(b.contributionId)).toMatchObject({ refundAmountPennies: 4500 });
    expect((await money.getEventMoney(admin, ev.id)).takenPennies).toBe(1000);
  });

  // ── Cancelling one place of several ───────────────────────────────────────

  it("cancelling one place of a booking for three refunds that place's share, and the last place what is left", async () => {
    const ev = await paidEvent();
    const b = await severalPlaces(ev.id, threeStandard, { donationPennies: 1000 });
    const intent = await pay(b);

    const first = await events.cancelTicket(admin, b.ticketIds[1]!);
    expect(first).toMatchObject({ ok: true, refunded: true });
    expect(refunds.at(-1)).toMatchObject({ payment_intent: intent, amount: 4500 });
    // Partly refunded is not refunded: the other two places are still paid for,
    // and the booking can still be refunded further.
    expect(await row(b.contributionId)).toMatchObject({ status: "succeeded", refundAmountPennies: 4500, refundedAt: null });

    // Stripe's charge.refunded for it: already carried by the booking's row, so
    // none of it is spread onto the gift paid by the same payment.
    await stripe.applySettlement({ kind: "record_refund", paymentIntentId: intent, refundedPennies: 4500, refundId: "re_test_1" });
    expect(await row(b.donationContributionId!)).toMatchObject({ refundAmountPennies: null });
    expect(await row(b.contributionId)).toMatchObject({ refundAmountPennies: 4500 });

    const m = await money.getEventMoney(admin, ev.id);
    expect(m.booked).toBe(2);
    expect(m.takenPennies).toBe(9000 + 1000);

    await events.cancelTicket(admin, b.ticketIds[0]!);
    await events.cancelTicket(admin, b.ticketIds[2]!);
    expect(refunds.map((r) => r.amount)).toEqual([4500, 4500, 4500]);
    expect(await row(b.contributionId)).toMatchObject({ status: "refunded", refundAmountPennies: 13500 });
    expect(await eventsReportNet(ev.id)).toBe(0);
  });

  it("lists a place refunded with a reason nowhere as owed, and a refund Stripe refused as owed", async () => {
    const ev = await paidEvent();
    const b = await severalPlaces(ev.id, threeStandard);
    await pay(b);
    const owed = async () => (await reports.runReport(admin, "sales", { period: { from: "2000-01-01", to: "2099-12-31" } })).notes?.find((x) => /refund owed or not confirmed/.test(x)) ?? null;

    expect(await events.cancelTicket(admin, b.ticketIds[1]!, { reason: "Cannot travel" })).toMatchObject({ ok: true, refunded: true });
    expect(await row(b.contributionId)).toMatchObject({ status: "succeeded", refundAmountPennies: 4500, refundNote: null });
    expect(await owed()).toBeNull();

    refuse = true;
    expect(await events.cancelTicket(admin, b.ticketIds[2]!, { reason: "Unwell" })).toMatchObject({ ok: true, refunded: false, refundFailed: true });
    expect(await row(b.contributionId)).toMatchObject({ status: "succeeded", refundAmountPennies: 4500, refundNote: expect.stringMatching(/^Refund FAILED/) });
    expect(await owed()).toMatch(/^1 payment \(£135\.00\) is flagged as refund owed or not confirmed/);
  });

  it("tells nobody a refund failed when Stripe answered with a 5xx", async () => {
    const UNCONFIRMED = "Your refund isn’t confirmed yet. We’ll email you when it is. If you haven’t heard within a week, please contact us.";
    const ev = await paidEvent();
    const b = await severalPlaces(ev.id, threeStandard);
    await pay(b);
    silent = true;

    sent.length = 0;
    expect(await events.cancelTicket(admin, b.ticketIds[0]!, { reason: "Unwell" })).toMatchObject({ ok: true, refunded: false, refundFailed: false, refundUnconfirmed: true });
    expect(sent.map((m) => m.text).join()).toContain(UNCONFIRMED);

    sent.length = 0;
    expect(await events.cancelEvent(admin, ev.id, { reason: "Speaker unwell" })).toMatchObject({ ok: true, refunded: 0, refundFailures: 0, refundsUnconfirmed: 1 });
    const texts = sent.map((m) => m.text).join();
    expect(texts).toContain(UNCONFIRMED);
    expect(texts).not.toContain("didn’t go through");
  });

  it("cancelling the event refunds a booking for three once, in full", async () => {
    const ev = await paidEvent();
    const b = await severalPlaces(ev.id, threeStandard);
    await pay(b);

    const res = await events.cancelEvent(admin, ev.id, { reason: "The facilitator is unwell." });
    expect(res).toMatchObject({ ok: true, refunded: 1, refundFailures: 0 });
    expect(refunds.map((r) => r.amount)).toEqual([13500]);
    // The reason is the event's, not a refund needing anyone's attention.
    expect(await row(b.contributionId)).toMatchObject({ status: "refunded", refundAmountPennies: 13500, refundNote: null });
  });

  // ── An older booking at two rates ─────────────────────────────────────────

  /** A member's own place at £30 and two guests' at the £45 standard rate: one
   *  £120 payment, each place written with its own price and its own person. */
  async function bookingForOthers() {
    const ev = await paidEvent();
    await db.insert(schema.eventTicketTypes).values({ eventId: ev.id, label: "Member", pricePennies: 3000, audience: "members", position: 1 });
    const [ada] = await db.insert(schema.members).values({ email: `ada-${n++}@example.org`, firstName: "Ada", lastName: "Payer" }).returning();
    const guests = await db
      .insert(schema.members)
      .values([
        { email: `bo-${n++}@example.org`, firstName: "Bo", lastName: "Guest", filingState: "contact" },
        { email: `cy-${n++}@example.org`, firstName: "Cy", lastName: "Guest", filingState: "contact" },
      ])
      .returning();
    const r = await severalPlaces(
      ev.id,
      [
        { pricePennies: 3000, label: "Member", memberId: ada!.id },
        { pricePennies: 4500, memberId: guests[0]!.id },
        { pricePennies: 4500, memberId: guests[1]!.id },
      ],
      { payerId: ada!.id },
    );
    const intent = await pay(r);
    sent.length = 0;
    return { ev, ada: ada!, contributionId: r.contributionId, ticketIds: r.ticketIds, intent };
  }

  it("cancelling one place of a booking at two rates refunds what that place cost", async () => {
    const b = await bookingForOthers();
    // A guest's place: £45, not the even split's £40.
    await events.cancelTicket(admin, b.ticketIds[1]!);
    // The booker's own: £30.
    await events.cancelTicket(admin, b.ticketIds[0]!);
    // The last: what is left.
    await events.cancelTicket(admin, b.ticketIds[2]!);
    expect(refunds.map((r) => r.amount)).toEqual([4500, 3000, 4500]);
    expect(await row(b.contributionId)).toMatchObject({ status: "refunded", refundAmountPennies: 12000 });
  });

  it("🛑 cancelling the event tells each person once, and only the payer that their money is back, even with no place of their own left", async () => {
    const b = await bookingForOthers();
    await events.cancelTicket(admin, b.ticketIds[0]!);
    sent.length = 0;

    const res = await events.cancelEvent(admin, b.ev.id, { reason: "The facilitator is unwell." });
    // What was left of the one payment, refunded once.
    expect(res).toMatchObject({ ok: true, refunded: 1, notified: 3 });
    expect(refunds.map((r) => r.amount)).toEqual([3000, 9000]);

    const told = (to: string) => sent.filter((m) => m.to === to);
    const [payer] = told(b.ada.email);
    expect(told(b.ada.email)).toHaveLength(1);
    expect(payer!.text).toContain("We’ve refunded your payment.");
    const guests = sent.filter((m) => m.to !== b.ada.email);
    expect(guests).toHaveLength(2);
    for (const g of guests) expect(g.text).not.toContain("We’ve refunded your payment.");
  });

  // ── Cancelling while the buyer is on Stripe's page ────────────────────────

  it("cancelling the event closes the payment page of a booking not yet paid for", async () => {
    const ev = await paidEvent();
    const b = await book(ev.id);
    expect((await row(b.contributionId)).metadata).toMatchObject({ checkoutSessionId: "cs_test_1" });

    await events.cancelEvent(admin, ev.id, {});

    expect(expired).toEqual(["cs_test_1"]);
    expect(refunds).toEqual([]);
  });

  it("cancelling a booking not yet paid for closes its page, and the release after it asks nobody to book again", async () => {
    const ev = await paidEvent();
    const b = await book(ev.id);

    await events.cancelTicket(admin, b.ticketIds[0]!);
    expect(expired).toEqual(["cs_test_1"]);

    // Stripe's checkout.session.expired for it: the unpaid rows go, but the
    // place came back at the cancel, so no place is offered twice.
    const res = await stripe.applySettlement({ kind: "release_expired_booking", contributionIds: [b.contributionId], sessionId: "cs_test_1" });
    expect(res.changed).toBe(0);
    expect(await db.select().from(schema.contributions).where(eq(schema.contributions.id, b.contributionId))).toEqual([]);
  });

  it("leaves the page open while other places in the booking are still booked", async () => {
    const ev = await paidEvent();
    const b = await severalPlaces(ev.id, [{ pricePennies: 4500 }, { pricePennies: 4500 }]);
    await stripe.createContributionCheckout(b.contributionId, { successUrl: "http://localhost/events?booked=1", cancelUrl: "http://localhost/events?cancelled=1" });

    await events.cancelTicket(admin, b.ticketIds[1]!);

    expect(expired).toEqual([]);
  });
});
