import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// A ticket type's "At most N places".
//
// `events.capacity` is the event's total; each type may carry a ceiling drawn
// from it. NOT a split — the limits need not add up to the total, and the only
// refusal on saving is a limit above it. A booking needs room in BOTH its type
// and the event, counted under the event's row lock, so two people cannot both
// take the last place. The numbers are WordPress's own conference: Society Students
// 33, Members 65, Non-members 2, on a room of 100.
describe.skipIf(!hasDb)("ticket type limits (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let money: typeof import("../../src/services/event-money.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { role: "superadmin" } as const;
  let n = 0;

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    money = await import("../../src/services/event-money.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  /** A free, public, bookable event with the given types. Free, so bookings
   *  really happen with Stripe dormant, which is the state the suite runs in. */
  async function eventWith(capacity: number | null, types: { label: string; maxPlaces: number | null }[]) {
    const [ev] = await db
      .insert(schema.events)
      .values({
        title: "Annual Conference",
        slug: `conf-${n++}`,
        startsAt: new Date(Date.now() + 30 * 86400000),
        published: true,
        bookingOpen: true,
        capacity,
      })
      .returning();
    if (types.length > 0) {
      await db
        .insert(schema.eventTicketTypes)
        .values(types.map((t, i) => ({ eventId: ev!.id, label: t.label, pricePennies: 0, audience: "public" as const, maxPlaces: t.maxPlaces, position: i })));
    }
    return ev!;
  }

  /** `count` live seats of one type, written straight in: the precondition,
   *  not the thing under test. */
  async function seat(eventId: string, label: string, count: number) {
    if (count === 0) return;
    await db.insert(schema.eventTickets).values(Array.from({ length: count }, (_, i) => ({ eventId, ticketType: label, attendeeName: `${label} ${i}` })));
  }

  const liveOf = async (eventId: string, label: string) =>
    (
      await db
        .select()
        .from(schema.eventTickets)
        .where(and(eq(schema.eventTickets.eventId, eventId), eq(schema.eventTickets.ticketType, label), isNull(schema.eventTickets.cancelledAt)))
    ).length;

  const book = (eventId: string, label: string, who: string) =>
    events.bookEvent(null, eventId, { ticketLabel: label, attendeeEmail: `${who}@example.com`, attendeeName: who });

  /** Open the app pool's connections before a race. A cold pool connects one
   *  at a time, which serialises the racers by accident and lets the test pass
   *  with no lock at all. */
  async function warmPool() {
    const { db: appDb } = await import("../../src/db/client.js");
    const { sql } = await import("drizzle-orm");
    await Promise.all(Array.from({ length: 6 }, () => appDb.execute(sql`select pg_sleep(0.05)`)));
  }

  const wordpress = [
    { label: "Society Students", pricePennies: 0, audience: "public" as const, maxPlaces: 33 },
    { label: "Members", pricePennies: 0, audience: "public" as const, maxPlaces: 65 },
    { label: "Non-members", pricePennies: 0, audience: "public" as const, maxPlaces: 2 },
  ];

  describe("saving a limit", () => {
    it("stores each type's limit and reads it back, blank as no limit", async () => {
      const ev = await eventWith(100, []);
      const saved = await events.updateEvent(admin, ev.id, { capacity: 100, tiers: [...wordpress, { label: "Guest", pricePennies: 0, audience: "public", maxPlaces: null }] });
      expect(saved?.tiers.map((t) => [t.label, t.maxPlaces])).toEqual([
        ["Society Students", 33],
        ["Members", 65],
        ["Non-members", 2],
        ["Guest", null],
      ]);
    });

    it("refuses a limit above the event's total, naming the type, and writes nothing", async () => {
      const ev = await eventWith(100, [{ label: "Members", maxPlaces: 65 }]);
      const tiers = wordpress.map((t) => (t.label === "Members" ? { ...t, maxPlaces: 120 } : t));
      await expect(events.updateEvent(admin, ev.id, { capacity: 100, tiers })).rejects.toMatchObject({ code: "invalid", message: "Members can’t have more than the event’s 100 places." });
      const [after] = await db.select().from(schema.eventTicketTypes).where(eq(schema.eventTicketTypes.eventId, ev.id));
      expect(after?.maxPlaces, "the refused save left the old limit alone").toBe(65);
    });
  });

  describe("booking against a limit", () => {
    it("refuses a type at its limit while the event still has room, and says which", async () => {
      const ev = await eventWith(100, [
        { label: "Members", maxPlaces: 65 },
        { label: "Non-members", maxPlaces: 2 },
      ]);
      await seat(ev.id, "Non-members", 2);
      expect(await book(ev.id, "Non-members", "late")).toEqual({ ok: false, reason: "type_full" });
      // The room is not full: the other type still books.
      expect(await book(ev.id, "Members", "member")).toMatchObject({ ok: true });
    });

    it("🛑 a type with room of its own is still refused when the EVENT is full — not a split", async () => {
      const ev = await eventWith(100, [
        { label: "Society Students", maxPlaces: 33 },
        { label: "Members", maxPlaces: 65 },
        { label: "Guest", maxPlaces: 100 },
      ]);
      await seat(ev.id, "Members", 65);
      await seat(ev.id, "Guest", 35);
      expect(await book(ev.id, "Society Students", "student")).toEqual({ ok: false, reason: "full" });
    });

    it("🛑 RACE: five people pressing Book for the last place of a limited type seat exactly one", async () => {
      // The event has plenty of room; the TYPE has one place left. Every call
      // passes the early checks together, before any of them has written — so
      // only the recount under the event's row lock can tell them apart. Without
      // it, more than one is seated.
      const ev = await eventWith(100, [{ label: "Non-members", maxPlaces: 2 }]);
      await seat(ev.id, "Non-members", 1);
      await warmPool();
      const results = await Promise.all(["a", "b", "c", "d", "e"].map((who) => book(ev.id, "Non-members", `racer-${who}`)));
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok).map((r) => (r.ok ? null : r.reason))).toEqual(["type_full", "type_full", "type_full", "type_full"]);
      expect(await liveOf(ev.id, "Non-members")).toBe(2);
    });

    it("🛑 RACE: the event's total holds the same way", async () => {
      const ev = await eventWith(3, [{ label: "Standard", maxPlaces: null }]);
      await seat(ev.id, "Standard", 2);
      await warmPool();
      const results = await Promise.all(["a", "b", "c", "d"].map((who) => book(ev.id, "Standard", `racer-${who}`)));
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(await liveOf(ev.id, "Standard")).toBe(3);
    });
  });

  describe("reading the counts", () => {
    it("the admin's money read and the public page carry places taken per type", async () => {
      const ev = await eventWith(100, [
        { label: "Society Students", maxPlaces: 33 },
        { label: "Members", maxPlaces: 65 },
      ]);
      await seat(ev.id, "Society Students", 15);
      await seat(ev.id, "Members", 4);
      // Keyed by the type's id (services/event-ticket-type.ts). These seats
      // carry only a label, so they are counted by the label fallback.
      const types = await db.select({ id: schema.eventTicketTypes.id, label: schema.eventTicketTypes.label }).from(schema.eventTicketTypes).where(eq(schema.eventTicketTypes.eventId, ev.id));
      const idOf = (label: string) => types.find((t) => t.label === label)!.id;
      const expected = { [idOf("Society Students")]: 15, [idOf("Members")]: 4 };
      expect((await money.getEventMoney(admin, ev.id)).bookedByType).toEqual(expected);
      expect((await events.getEventBySlug(ev.slug))?.bookedByType).toEqual(expected);
    });
  });
});
