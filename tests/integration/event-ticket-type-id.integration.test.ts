import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// A stable ticket-type id on every ticket.
//
// Everything that counts or groups by type (the "At most N places" limit, the
// places-left line, the attendee list's concessions) must survive somebody
// renaming a type, so a label alone is not enough. Every seat carries the
// type's id as well, the type rows keep their ids across a save, and every
// per-type count goes through the one rule in services/event-ticket-type.ts:
// the id, or for a ticket without one (a removed type's, or one written before
// the id existed) its label.

describe.skipIf(!hasDb)("ticket type id (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { role: "superadmin" } as const;
  let n = 0;

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  type TypeSpec = { label: string; maxPlaces?: number | null };

  /** A free, public, bookable event with the given types, in order. Free, so
   *  bookings really happen with Stripe dormant, the state the suite runs in. */
  async function eventWith(types: TypeSpec[], opts: { capacity?: number | null } = {}) {
    const [ev] = await db
      .insert(schema.events)
      .values({
        title: "Annual Conference",
        slug: `type-id-${n++}`,
        startsAt: new Date(Date.now() + 30 * 86400000),
        published: true,
        bookingOpen: true,
        capacity: opts.capacity ?? 100,
      })
      .returning();
    if (types.length > 0) {
      await db.insert(schema.eventTicketTypes).values(
        types.map((t, i) => ({
          eventId: ev!.id,
          label: t.label,
          pricePennies: 0,
          audience: "public" as const,
          concession: false,
          maxPlaces: t.maxPlaces ?? null,
          position: i,
        })),
      );
    }
    return ev!;
  }

  const typesOf = (eventId: string) =>
    db
      .select({ id: schema.eventTicketTypes.id, label: schema.eventTicketTypes.label, position: schema.eventTicketTypes.position })
      .from(schema.eventTicketTypes)
      .where(eq(schema.eventTicketTypes.eventId, eventId))
      .orderBy(asc(schema.eventTicketTypes.position));

  const ticketsOf = (eventId: string) =>
    db
      .select({ id: schema.eventTickets.id, label: schema.eventTickets.ticketType, typeId: schema.eventTickets.ticketTypeId, name: schema.eventTickets.attendeeName })
      .from(schema.eventTickets)
      .where(eq(schema.eventTickets.eventId, eventId))
      .orderBy(asc(schema.eventTickets.createdAt), asc(schema.eventTickets.attendeeName));

  const book = (eventId: string, label: string, who: string) =>
    events.bookEvent(null, eventId, { ticketLabel: label, attendeeEmail: `${who}@example.com`, attendeeName: who });

  /** The editor's save: every type, with the id it was read with. */
  async function saveTypes(eventId: string, types: { id?: string; label: string; maxPlaces?: number | null }[]) {
    return events.updateEvent(admin, eventId, {
      tiers: types.map((t) => ({ id: t.id, label: t.label, pricePennies: 0, audience: "public" as const, concession: false, maxPlaces: t.maxPlaces ?? null })),
    });
  }

  describe("every booking writes the type's id", () => {
    it("on the booking's place, beside the label", async () => {
      const ev = await eventWith([{ label: "Member" }, { label: "Standard" }]);
      expect(await book(ev.id, "Standard", "party")).toMatchObject({ ok: true });
      const [, standard] = await typesOf(ev.id);
      const seats = await ticketsOf(ev.id);
      expect(seats).toHaveLength(1);
      for (const s of seats) expect([s.label, s.typeId]).toEqual(["Standard", standard!.id]);
    });
  });

  describe("a type's id outlives a save", () => {
    it("🛑 a rename keeps the id, and the tickets keep the label they were booked under", async () => {
      const ev = await eventWith([{ label: "Early bird" }, { label: "Standard" }]);
      const [early, standard] = await typesOf(ev.id);
      await book(ev.id, "Early bird", "early");
      await saveTypes(ev.id, [
        { id: early!.id, label: "Early rate" },
        { id: standard!.id, label: "Standard" },
      ]);
      expect((await typesOf(ev.id)).map((t) => [t.id, t.label])).toEqual([
        [early!.id, "Early rate"],
        [standard!.id, "Standard"],
      ]);
      expect((await ticketsOf(ev.id)).map((t) => [t.label, t.typeId])).toEqual([["Early bird", early!.id]]);
    });

    it("🛑 removing a booked type neither takes the seat with it nor is refused", async () => {
      const ev = await eventWith([{ label: "Early bird" }, { label: "Standard" }]);
      const [, standard] = await typesOf(ev.id);
      await book(ev.id, "Early bird", "early");
      await expect(saveTypes(ev.id, [{ id: standard!.id, label: "Standard" }])).resolves.not.toBeNull();
      expect((await typesOf(ev.id)).map((t) => t.label)).toEqual(["Standard"]);
      // The seat survives with the label it was booked under, and no type.
      expect((await ticketsOf(ev.id)).map((t) => [t.label, t.typeId])).toEqual([["Early bird", null]]);
      expect(await events.ticketCountFor(ev.id)).toBe(1);
      expect((await events.getEventBySlug(ev.slug))?.bookedByType).toEqual({});
    });

    it("an id from ANOTHER event claims nothing: that event's type is untouched", async () => {
      const other = await eventWith([{ label: "Member" }]);
      const [theirs] = await typesOf(other.id);
      const ev = await eventWith([]);
      await saveTypes(ev.id, [{ id: theirs!.id, label: "Hijacked" }]);
      expect((await typesOf(other.id)).map((t) => [t.id, t.label])).toEqual([[theirs!.id, "Member"]]);
      const [mine] = await typesOf(ev.id);
      expect(mine!.label).toBe("Hijacked");
      expect(mine!.id).not.toBe(theirs!.id);
    });
  });

  describe("🛑 a renamed type keeps its places", () => {
    it("the type's own limit: renaming it does not free the places already taken", async () => {
      const ev = await eventWith([{ label: "Non-members", maxPlaces: 2 }, { label: "Members" }]);
      const [guest, member] = await typesOf(ev.id);
      await book(ev.id, "Non-members", "one");
      await book(ev.id, "Non-members", "two");
      await saveTypes(ev.id, [
        { id: guest!.id, label: "Guests", maxPlaces: 2 },
        { id: member!.id, label: "Members" },
      ]);
      // By label, "Guests" had nobody booked and two places free.
      expect(await book(ev.id, "Guests", "three")).toEqual({ ok: false, reason: "type_full" });
      expect((await events.getEventBySlug(ev.slug))?.bookedByType).toEqual({ [guest!.id]: 2 });
    });
  });

  describe("a ticket with no type id is counted by its label", () => {
    it("a label-only seat counts toward its type beside the ones with ids", async () => {
      const ev = await eventWith([{ label: "Non-members", maxPlaces: 2 }]);
      await book(ev.id, "Non-members", "new-version");
      await db.insert(schema.eventTickets).values({ eventId: ev.id, ticketType: "Non-members", attendeeName: "old-version" });
      const [type] = await typesOf(ev.id);
      expect((await events.getEventBySlug(ev.slug))?.bookedByType).toEqual({ [type!.id]: 2 });
      expect(await book(ev.id, "Non-members", "third")).toEqual({ ok: false, reason: "type_full" });
    });

    it("🛑 the label fallback stays inside the ticket's own event", async () => {
      // In a plain SELECT drizzle prints an interpolated column bare, which
      // binds to the subquery's own table and would match a type of the same
      // label on ANY event.
      const other = await eventWith([{ label: "Standard", maxPlaces: 1 }]);
      const ev = await eventWith([{ label: "Standard", maxPlaces: 1 }]);
      await db.insert(schema.eventTickets).values({ eventId: other.id, ticketType: "Standard", attendeeName: "elsewhere" });
      const [mine] = await typesOf(ev.id);
      expect((await events.getEventBySlug(ev.slug))?.bookedByType).toEqual({});
      expect(await book(ev.id, "Standard", "first")).toMatchObject({ ok: true });
      expect((await events.getEventBySlug(ev.slug))?.bookedByType).toEqual({ [mine!.id]: 1 });
    });
  });
});
