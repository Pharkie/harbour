import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// The counts behind the lines a public page says to encourage a booking
// (services/event-nudges.ts). The wording and the order are the rule's, unit
// tested in tests/unit/event-nudges.test.ts; what needs a database to be wrong
// is WHICH tickets and WHICH previous event are counted.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("what a public page says to encourage a booking (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let nudges: typeof import("../../src/services/event-nudges.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    nudges = await import("../../src/services/event-nudges.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => {
    await resetDb();
  });
  afterAll(async () => resetDb());

  const NOW = new Date("2026-09-26T10:00:00Z");
  const DAY = 86_400_000;

  const seedEvent = async (o: { category: string; startsAt: Date; capacity: number | null; cancelled?: boolean; published?: boolean }) => {
    const [ev] = await db
      .insert(schema.events)
      .values({
        title: `${o.category} ${o.startsAt.toISOString()}`,
        slug: `${o.category}-${Math.random().toString(16).slice(2, 10)}`,
        category: o.category,
        startsAt: o.startsAt,
        capacity: o.capacity,
        published: o.published ?? true,
        cancelledAt: o.cancelled ? new Date(NOW.getTime() - DAY) : null,
      })
      .returning();
    return ev!;
  };

  const seedTickets = async (eventId: string, n: number, opts: { at: Date; cancelled?: boolean }) => {
    if (n < 1) return;
    await db.insert(schema.eventTickets).values(
      Array.from({ length: n }, (_, i) => ({
        eventId,
        attendeeName: `Attendee ${i + 1}`,
        attendeeEmail: `nudge-${i + 1}-${Math.random().toString(16).slice(2, 8)}@example.invalid`,
        ticketType: "Standard",
        createdAt: opts.at,
        cancelledAt: opts.cancelled ? opts.at : null,
      })),
    );
  };

  /** The lines for one event, as the listing would pass it in. */
  const linesFor = async (ev: { id: string; category: string | null; startsAt: Date; capacity: number | null }) => {
    const tickets = await db.select({ eventId: schema.eventTickets.eventId, cancelledAt: schema.eventTickets.cancelledAt }).from(schema.eventTickets);
    const booked = tickets.filter((t) => t.eventId === ev.id && t.cancelledAt == null).length;
    return (await nudges.nudgesFor([{ ...ev, booked }], NOW)).get(ev.id);
  };

  it("counts the places booked in the last seven days, and not the cancelled ones", async () => {
    const ev = await seedEvent({ category: "webinar", startsAt: new Date(NOW.getTime() + 100 * DAY), capacity: 150 });
    await seedTickets(ev.id, 6, { at: new Date(NOW.getTime() - 2 * DAY) });
    await seedTickets(ev.id, 3, { at: new Date(NOW.getTime() - 2 * DAY), cancelled: true });
    await seedTickets(ev.id, 20, { at: new Date(NOW.getTime() - 8 * DAY) });
    expect(await linesFor(ev)).toEqual(["6 booked this week"]);
  });

  it("four this week is not said at all", async () => {
    const ev = await seedEvent({ category: "webinar", startsAt: new Date(NOW.getTime() + 100 * DAY), capacity: 150 });
    await seedTickets(ev.id, 4, { at: new Date(NOW.getTime() - DAY) });
    expect(await linesFor(ev)).toEqual([]);
  });

  it("last year's conference sold out, when it did", async () => {
    const last = await seedEvent({ category: "conference", startsAt: new Date("2025-10-18T08:30:00Z"), capacity: 120 });
    await seedTickets(last.id, 120, { at: new Date("2025-09-01T10:00:00Z") });
    const next = await seedEvent({ category: "conference", startsAt: new Date("2026-12-12T09:30:00Z"), capacity: 150 });
    expect(await linesFor(next)).toEqual(["Last year’s conference sold out"]);
  });

  it("🛑 takes the LAST one, not the last one that sold out", async () => {
    // A full webinar in the spring, then one with room to spare in the summer.
    // "The last one sold out" would be a sentence about the spring.
    const spring = await seedEvent({ category: "webinar", startsAt: new Date("2026-04-10T17:30:00Z"), capacity: 80 });
    await seedTickets(spring.id, 80, { at: new Date("2026-04-01T10:00:00Z") });
    await seedEvent({ category: "webinar", startsAt: new Date("2026-07-10T17:30:00Z"), capacity: 80 });
    const next = await seedEvent({ category: "webinar", startsAt: new Date(NOW.getTime() + 100 * DAY), capacity: 80 });
    expect(await linesFor(next)).toEqual([]);
  });

  it("🛑 names the early rate first, and not once it is at its own \"At most N places\"", async () => {
    const ev = await seedEvent({ category: "webinar", startsAt: new Date(NOW.getTime() + 100 * DAY), capacity: 150 });
    // Real type rows: places are counted per type by the type's id
    // (services/event-ticket-type.ts), and these seats carry only the label.
    const [earlyType, standardType] = await db
      .insert(schema.eventTicketTypes)
      .values([
        { eventId: ev.id, label: "Early bird", pricePennies: 6000, audience: "public" as const, maxPlaces: 3, position: 0 },
        { eventId: ev.id, label: "Standard", pricePennies: 8000, audience: "public" as const, position: 1 },
      ])
      .returning({ id: schema.eventTicketTypes.id });
    const tiers = [
      { id: earlyType!.id, label: "Early bird", pricePennies: 6000, audience: "public" as const, eligibility: null, concession: false, maxPlaces: 3, onSaleUntil: "2026-10-01" },
      { id: standardType!.id, label: "Standard", pricePennies: 8000, audience: "public" as const, eligibility: null, concession: false, maxPlaces: null, onSaleUntil: null },
    ];
    const early = (n: number) =>
      db.insert(schema.eventTickets).values(
        Array.from({ length: n }, (_, i) => ({
          eventId: ev.id,
          attendeeName: `Early ${i + 1}`,
          attendeeEmail: `early-${i + 1}-${Math.random().toString(16).slice(2, 8)}@example.invalid`,
          ticketType: "Early bird",
          createdAt: new Date(NOW.getTime() - 30 * DAY),
        })),
      );
    await early(2);
    expect((await nudges.nudgesFor([{ ...ev, booked: 2, tiers }], NOW)).get(ev.id)).toEqual(["Early bird ends 1 October"]);
    await early(1);
    expect((await nudges.nudgesFor([{ ...ev, booked: 3, tiers }], NOW)).get(ev.id)).toEqual([]);
  });
});
