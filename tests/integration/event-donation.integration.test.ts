import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// An optional donation added at event checkout.
//
// The gift is NOT part of the ticket price: it is its own contribution, with its
// own type and fund, so it reaches the donations report and the Gift Aid column
// instead of disappearing into event income. One payment, two ledger rows.
//
// Stripe is dormant in this repo, so the guard that refuses money we can't take
// would refuse every case here. The key is set BEFORE the service is imported
// (it's captured at module load) so the recording path can be exercised; nothing
// in bookEvent calls Stripe — the Checkout Session is created by the route.
describe.skipIf(!hasDb)("event booking + optional donation (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let n = 0;

  beforeAll(async () => {
    db = await getTestDb();
    process.env.STRIPE_SECRET_KEY = "sk_test_not_a_real_key_for_the_guard_only";
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => {
    delete process.env.STRIPE_SECRET_KEY;
    await resetDb();
  });
  beforeEach(async () => resetDb());

  // The column defaults ON for new events (0110), but this fixture sets it
  // EXPLICITLY either way: the rule under test is that an event has to ask before
  // a gift can be attached to it, and a test that leaned on the default would stop
  // testing that the day the default moved.
  async function eventWithTicket(pricePennies: number, donationsEnabled = true) {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Talk", slug: `d-${n++}`, startsAt: new Date(Date.now() + 7 * 86400000), published: true, bookingOpen: true, donationsEnabled })
      .returning();
    await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies, audience: "public", position: 0 });
    return ev!;
  }

  // The column is an enum, so the helper takes the enum's own union rather than a
  // bare string.
  const contributionsFor = async (memberId: string, type: "event_ticket" | "donation") =>
    db.select().from(schema.contributions).where(and(eq(schema.contributions.memberId, memberId), eq(schema.contributions.type, type)));

  it("records the gift as its own donation, to the general fund", async () => {
    const ev = await eventWithTicket(2500);
    const res = await events.bookEvent(null, ev.id, {
      ticketLabel: "Standard",
      attendeeName: "Jane Smith",
      attendeeEmail: "jane@example.com",
      donationPennies: 1000,
    });
    expect(res.ok).toBe(true);

    const [person] = await db.select().from(schema.members).where(eq(schema.members.email, "jane@example.com"));
    const tickets = await contributionsFor(person!.id, "event_ticket");
    const gifts = await contributionsFor(person!.id, "donation");

    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.amountPennies).toBe(2500); // the ticket price is untouched
    expect(gifts).toHaveLength(1);
    expect(gifts[0]!.amountPennies).toBe(1000);
    expect(gifts[0]!.status).toBe("pending"); // settles with the payment
    // The fund matters: an event page carries no fund context, so an unqualified
    // gift is a general-fund gift, not a bursary one.
    expect((gifts[0]!.metadata as { fund?: string })?.fund).toBe("general");
    expect(res.ok && res.donationContributionId).toBe(gifts[0]!.id);
  });

  it("a gift on a FREE ticket is still money, so the booking is no longer free", async () => {
    const ev = await eventWithTicket(0);
    const res = await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeEmail: "gift@example.com", donationPennies: 500 });
    expect(res).toMatchObject({ ok: true, free: false, pricePennies: 0, donationPennies: 500 });

    const [person] = await db.select().from(schema.members).where(eq(schema.members.email, "gift@example.com"));
    // The free ticket settles immediately; the gift waits for the payment.
    expect((await contributionsFor(person!.id, "event_ticket"))[0]!.status).toBe("succeeded");
    expect((await contributionsFor(person!.id, "donation"))[0]!.status).toBe("pending");
  });

  it("no donation leaves the booking exactly as it was", async () => {
    const ev = await eventWithTicket(0);
    const res = await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeEmail: "plain@example.com" });
    expect(res).toMatchObject({ ok: true, free: true });
    const [person] = await db.select().from(schema.members).where(eq(schema.members.email, "plain@example.com"));
    expect(await contributionsFor(person!.id, "donation")).toHaveLength(0);
  });

  it("refuses a gift on an event that doesn't invite one, and books nothing", async () => {
    // The form hides the field on such an event; this is the authority behind it,
    // so a hand-made POST can't attach an appeal to an AGM.
    const ev = await eventWithTicket(0, false);
    const res = await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeEmail: "quiet@example.com", donationPennies: 1000 });
    expect(res).toMatchObject({ ok: false, reason: "donations_off" });
    expect(await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev.id))).toHaveLength(0);
  });

  it("still books normally on an event that doesn't invite a gift", async () => {
    const ev = await eventWithTicket(0, false);
    expect(await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeEmail: "normal@example.com" })).toMatchObject({ ok: true, free: true });
  });

  it("refuses an amount outside the donation bounds, and books nothing", async () => {
    const ev = await eventWithTicket(0);
    const tooSmall = await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeEmail: "small@example.com", donationPennies: 5 });
    expect(tooSmall).toMatchObject({ ok: false, reason: "bad_donation" });
    const tooBig = await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeEmail: "big@example.com", donationPennies: 100_000_000 });
    expect(tooBig).toMatchObject({ ok: false, reason: "bad_donation" });
    // A refused donation must not leave a seat behind: it is one decision, not two.
    expect(await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev.id))).toHaveLength(0);
  });
});
