import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * PLACES WORDPRESS SOLD COUNT AS PLACES (services/wp-event-places.ts).
 *
 * The payments import brings a WordPress ticket as money with the line's
 * quantity and the Harbour event, never a seat. Each place a still-standing
 * line paid for counts wherever Harbour reports an event's headcount: the
 * events list, the record's Booked total and Places row, the Events report and
 * the Conference tickets report. A line refunded in full holds none, and a
 * Harbour payment with a `quantity` of its own is counted through its seats,
 * never here.
 */
describe.skipIf(!(await testDbAvailable()))("places WordPress sold", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let events: typeof import("../../src/services/events.js");
  let money: typeof import("../../src/services/event-money.js");
  let reports: typeof import("../../src/services/reports.js");
  const admin = { id: "00000000-0000-0000-0000-00000000b0a2", role: "superadmin" as const };
  const DAY = 86_400_000;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    events = await import("../../src/services/events.js");
    money = await import("../../src/services/event-money.js");
    reports = await import("../../src/services/reports.js");
  });
  afterAll(async () => {
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "office-wp@example.org", firstName: "Ada", lastName: "Office" });
  });

  it("counts each standing line's quantity, and no refunded line, on every view of the event", async () => {
    const paidAt = new Date(Date.now() - 400 * DAY);
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Annual Conference 2025", slug: `conf-${Date.now()}`, category: "conference", startsAt: new Date(Date.now() - 300 * DAY), capacity: 120, published: true })
      .returning();
    const eventId = ev!.id;
    // A member when they paid, and a payer Harbour does not hold.
    const [member] = await db.insert(schema.members).values({ email: "ruth-wp@example.org", firstName: "Ruth", lastName: "Calder" }).returning();
    await db.insert(schema.membershipPeriods).values({ memberId: member!.id, startedAt: new Date(paidAt.getTime() - 30 * DAY), endedAt: null, source: "wp-import" });

    await db.insert(schema.contributions).values([
      // Two places, part refunded: both still count.
      { memberId: member!.id, type: "event_ticket", amountPennies: 9000, refundAmountPennies: 4500, status: "succeeded", createdAt: paidAt, metadata: { wpItemId: "7001", wpOrderId: "6001", wpEventId: "900", eventId, quantity: 2 } },
      { type: "event_ticket", amountPennies: 4500, status: "succeeded", createdAt: paidAt, metadata: { wpItemId: "7002", wpOrderId: "6002", wpEventId: "900", eventId, quantity: 1, donorName: "Sam Stranger" } },
      // Refunded in full: no place.
      { type: "event_ticket", amountPennies: 13500, refundAmountPennies: 13500, status: "refunded", createdAt: paidAt, metadata: { wpItemId: "7003", wpOrderId: "6003", wpEventId: "900", eventId, quantity: 3 } },
      // Harbour's own payment for several places: counted through its seats, not here.
      { type: "event_ticket", amountPennies: 9000, status: "succeeded", metadata: { eventId, quantity: 5 } },
    ]);
    // One Harbour seat, untouched, so attended once the event is over.
    await db.insert(schema.eventTickets).values({ eventId, ticketType: "Standard", pricePennies: 0 });

    const m = await money.getEventMoney(admin, eventId);
    // `booked` stays the seats, which the attendee email and the Tickets tab read.
    expect([m.booked, m.wpPlaces]).toEqual([1, 3]);

    const listed = (await events.listEventsForAdmin(admin)).find((e) => e.id === eventId);
    expect([listed?.booked, listed?.wpPlaces]).toEqual([4, 3]);

    const period = { period: { from: "2000-01-01", to: "2099-12-31" } };
    const evRow = (await reports.runReport(admin, "events", period)).rows.find((r) => (r.drill?.params as { id?: string } | undefined)?.id === eventId);
    // Event, date, tickets, attended.
    expect(evRow?.cells.slice(2, 4)).toEqual([4, 4]);

    const confRow = (await reports.runReport(admin, "conference-tickets", period)).rows.find((r) => (r.drill?.params as { id?: string } | undefined)?.id === eventId);
    // Tickets, members, non-members, concessions.
    expect(confRow?.cells.slice(2)).toEqual([4, 2, 2, 0]);
  });

  it("does not count a place as attended before the event has happened", async () => {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Spring Seminar", slug: `seminar-${Date.now()}`, startsAt: new Date(Date.now() + 10 * DAY), published: true })
      .returning();
    await db.insert(schema.contributions).values({ type: "event_ticket", amountPennies: 4500, status: "succeeded", metadata: { wpItemId: "7101", wpOrderId: "6101", wpEventId: "901", eventId: ev!.id, quantity: 2 } });

    const evRow = (await reports.runReport(admin, "events", { period: { from: "2000-01-01", to: "2099-12-31" } })).rows.find(
      (r) => (r.drill?.params as { id?: string } | undefined)?.id === ev!.id,
    );
    expect(evRow?.cells.slice(2, 4)).toEqual([2, 0]);
  });
});
