import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 A LISTING MUST KNOW HOW MUCH OF THE ROOM IS GONE, NOT JUST ITS SIZE.
//
// With only `capacity` on `EventSummary`, the homepage's next-event card would
// render "Book — £18" for an event whose own page answers "Sold out." and draws
// no form: not wrong about its inputs, but with no input that could tell it.
//
// The rule that reads the two numbers is `lib/event-capacity.ts` and is unit
// tested (tests/unit/event-capacity.test.ts). What is measured HERE is the
// number it is handed — that a public listing counts the LIVE tickets for each
// of its events, which is the half that needs a database to be wrong in the way
// that matters: a cancelled booking frees its seat, and counting it would leave
// an event that filled up once reading "Full" for ever with places going spare.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("places taken, on a public event listing (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  /** A published event a fortnight out, with a cap. */
  const seedEvent = async (title: string, capacity: number | null, daysOut = 14) => {
    const [ev] = await db
      .insert(schema.events)
      .values({
        title,
        slug: `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Math.random().toString(16).slice(2, 8)}`,
        startsAt: new Date(Date.now() + daysOut * 86_400_000),
        published: true,
        capacity,
      })
      .returning();
    return ev!;
  };

  /** Places taken on an event, live or cancelled. Written straight to the table
   *  rather than through `bookEvent`, because the point of the measurement is
   *  the READ: a booking made through the service would also be refused once the
   *  event filled, and could never produce the over-booked row below. */
  const seedTickets = async (eventId: string, n: number, opts: { cancelled?: boolean } = {}) => {
    if (n < 1) return;
    await db.insert(schema.eventTickets).values(
      Array.from({ length: n }, (_, i) => ({
        eventId,
        attendeeName: `Attendee ${i + 1}`,
        attendeeEmail: `attendee-${i + 1}-${Math.random().toString(16).slice(2, 8)}@example.invalid`,
        ticketType: "Standard",
        cancelledAt: opts.cancelled ? new Date() : null,
      })),
    );
  };

  const upcoming = async (title: string) => {
    const { upcoming: rows } = await events.listEvents();
    const row = rows.find((e) => e.title === title);
    expect(row, `${title} should be in the upcoming listing`).toBeDefined();
    return row!;
  };

  it("counts the live tickets for each event in the listing", async () => {
    const quiet = await seedEvent("Reading group", 20, 10);
    const busy = await seedEvent("Annual conference", 3, 20);
    await seedTickets(quiet.id, 2);
    await seedTickets(busy.id, 3);

    expect((await upcoming("Reading group")).booked).toBe(2);
    expect((await upcoming("Annual conference")).booked).toBe(3);
  });

  it("🛑 a CANCELLED booking holds no seat, so it is not counted", async () => {
    const ev = await seedEvent("Webinar on anxiety", 2);
    await seedTickets(ev.id, 2, { cancelled: true });
    await seedTickets(ev.id, 1);

    // Three rows in the table, one live place gone, one still to be had. Count
    // the cancellations in and this event is full and stays full.
    expect((await upcoming("Webinar on anxiety")).booked).toBe(1);
  });

  it("carries the same count on the homepage's next event and on the event's own page", async () => {
    // The two surfaces that must agree. `nextEvents` feeds the card and
    // `getEventBySlug` feeds the booking panel, by different routes — the
    // grouped read and the single-row one — and they have to agree or the card
    // is offering a place the panel refuses.
    const ev = await seedEvent("Existential supervision", 4, 3);
    await seedTickets(ev.id, 4);
    await seedTickets(ev.id, 2, { cancelled: true });

    const { next } = await events.nextEvents();
    expect(next?.title).toBe("Existential supervision");
    expect(next?.booked).toBe(4);
    expect((await events.getEventBySlug(ev.slug))?.booked).toBe(4);
  });

  it("a cancelled event is flagged on the public listing, and a live one is not", async () => {
    const live = await seedEvent("Live webinar", null, 5);
    const called = await seedEvent("Called-off webinar", null, 6);
    await db.update(schema.events).set({ cancelledAt: new Date() }).where((await import("drizzle-orm")).eq(schema.events.id, called.id));

    const { upcoming: rows } = await events.listEvents();
    expect(rows.find((e) => e.id === called.id)?.cancelled).toBe(true);
    expect(rows.find((e) => e.id === live.id)?.cancelled).toBe(false);
  });
});
