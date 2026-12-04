import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// AN EARLY RATE. A ticket type may stop being sold on a
// day, or N weeks before the event; after that `bookEvent` refuses it while the
// event's other rates stay on sale. The day is London's and the last one
// counts, so the boundary is UK midnight, and these pin it on both sides of a
// clock change, where a rule written as "an instant minus hours" goes wrong.
//
// Only `Date` is faked, so the clock the booking service reads can be put on
// either side of a midnight; the database keeps its own.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a ticket type's early rate (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-0000000000ab", role: "superadmin" as const };
  let n = 0;

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => {
    await resetDb();
    // A real member row: `updateEvent` writes an audit line naming the actor.
    await db.insert(schema.members).values({ id: admin.id, email: "office@example.org", firstName: "Ada", lastName: "Office" });
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => resetDb());

  /** Put the booking service's clock at `iso`. */
  const at = (iso: string) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(iso));
  };

  /** A published event with free public types (so a booking really happens
   *  while Stripe is dormant), each with the end given. */
  async function eventWith(startsAt: string, types: { label: string; saleEndsOn?: string; saleEndsWeeksBefore?: number }[]) {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Conference", slug: `conf-${n++}`, startsAt: new Date(startsAt), published: true, bookingOpen: true })
      .returning();
    await db.insert(schema.eventTicketTypes).values(
      types.map((t, i) => ({ eventId: ev!.id, label: t.label, pricePennies: 0, audience: "public" as const, saleEndsOn: t.saleEndsOn ?? null, saleEndsWeeksBefore: t.saleEndsWeeksBefore ?? null, position: i })),
    );
    return ev!;
  }

  const book = (eventId: string, ticketLabel: string) => events.bookEvent(null, eventId, { ticketLabel, attendeeEmail: `b${n++}@example.com` });

  it("books an early rate to the end of its last day and refuses it after, with the standard rate still on sale", async () => {
    const ev = await eventWith("2026-11-07T10:00:00Z", [{ label: "Early bird", saleEndsOn: "2026-10-01" }, { label: "Standard" }]);

    at("2026-10-01T22:59:00Z"); // 23:59 BST on the last day
    expect(await book(ev.id, "Early bird")).toMatchObject({ ok: true });

    at("2026-10-01T23:00:00Z"); // midnight BST: 2 October in London
    expect(await book(ev.id, "Early bird")).toEqual({ ok: false, reason: "sale_ended" });
    expect(await book(ev.id, "Standard"), "the event is still on sale at its other rate").toMatchObject({ ok: true });
  });

  it("closes at UK midnight on the day the clocks go back, not an hour early", async () => {
    // 25 Oct 2026 is 25 hours long: BST until 02:00, GMT after. Its midnight is
    // 00:00 UTC on the 26th. A rule that took BST's offset for the day's end
    // would close at 23:00 UTC and refuse the booking at 23:30.
    const ev = await eventWith("2026-11-21T10:00:00Z", [{ label: "Early bird", saleEndsOn: "2026-10-25" }, { label: "Standard" }]);

    at("2026-10-25T23:30:00Z"); // 23:30 GMT, still 25 October
    expect(await book(ev.id, "Early bird")).toMatchObject({ ok: true });

    at("2026-10-26T00:00:01Z");
    expect(await book(ev.id, "Early bird")).toEqual({ ok: false, reason: "sale_ended" });
  });

  it("counts 'weeks before' back from the event's day, and follows the event when it moves", async () => {
    // A 10:00 GMT Saturday; two weeks earlier is Saturday 24 October, in BST.
    // Counting 14 × 24 hours back from the start would close it at 10:00 UTC
    // that day, while the page said it was on sale all day.
    const ev = await eventWith("2026-11-07T10:00:00Z", [{ label: "Early bird", saleEndsWeeksBefore: 2 }, { label: "Standard" }]);

    at("2026-10-24T20:00:00Z");
    expect(await book(ev.id, "Early bird")).toMatchObject({ ok: true });
    at("2026-10-24T23:00:01Z"); // 00:00:01 BST on the 25th
    expect(await book(ev.id, "Early bird")).toEqual({ ok: false, reason: "sale_ended" });

    // Moved a week later, the early rate is on sale again until 31 October.
    await db.update(schema.events).set({ startsAt: new Date("2026-11-14T10:00:00Z") }).where(eq(schema.events.id, ev.id));
    expect(await book(ev.id, "Early bird")).toMatchObject({ ok: true });
  });

  it("refuses a set of types in which every one ends: bookings stay open until the event", async () => {
    const ev = await eventWith("2026-11-07T10:00:00Z", [{ label: "Standard" }]);
    await expect(
      events.updateEvent(admin, ev.id, {
        tiers: [
          { label: "Early bird", pricePennies: 8000, audience: "public", saleEndsOn: "2026-10-01" },
          { label: "Standard", pricePennies: 9500, audience: "public", saleEndsWeeksBefore: 1 },
        ],
      }),
    ).rejects.toThrow("Leave one ticket type on sale until the event.");
  });

  it("keeps an early rate out of the stored headline price", async () => {
    const ev = await eventWith("2026-11-07T10:00:00Z", [{ label: "Standard" }]);
    await events.updateEvent(admin, ev.id, {
      tiers: [
        { label: "Early bird", pricePennies: 8000, audience: "public", saleEndsOn: "2026-10-01" },
        { label: "Standard", pricePennies: 9500, audience: "public" },
        { label: "Member", pricePennies: 6500, audience: "members" },
      ],
    });
    const [row] = await db.select().from(schema.events).where(eq(schema.events.id, ev.id));
    expect(row).toMatchObject({ publicPricePennies: 9500, memberPricePennies: 6500 });
  });

  it("a copy keeps 'weeks before', and a fixed day becomes the same weeks before, so it follows the copy's new date", async () => {
    // A fixed day is kept, not dropped: dropping it would leave the copy's
    // early rate with no end at all, every place at the early price until the
    // day.
    const ev = await eventWith("2026-11-07T10:00:00Z", [
      { label: "Super early bird", saleEndsOn: "2026-09-12" },
      { label: "Early bird", saleEndsWeeksBefore: 4 },
      { label: "Standard" },
    ]);
    const copy = await events.duplicateEvent(admin, ev.id);
    const rows = await db.select().from(schema.eventTicketTypes).where(eq(schema.eventTicketTypes.eventId, copy!.id)).orderBy(asc(schema.eventTicketTypes.position));
    expect(rows.map((r) => [r.label, r.saleEndsOn, r.saleEndsWeeksBefore])).toEqual([
      ["Super early bird", null, 8],
      ["Early bird", null, 4],
      ["Standard", null, null],
    ]);

    // Next year's date, and the rate moves with it: eight weeks before.
    await events.updateEvent(admin, copy!.id, { startsAtLocal: "2027-11-06T10:00" });
    const moved = await events.getEventForAdmin(admin, copy!.id);
    expect(moved!.tiers.find((t) => t.label === "Super early bird")!.onSaleUntil).toBe("2027-09-11");
  });
});
