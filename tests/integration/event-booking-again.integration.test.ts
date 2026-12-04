import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Booking again. A booking takes one place; another place is another booking.
// A member takes the member rate once per event: the second booking is at the
// standard rate.
describe.skipIf(!hasDb)("booking again (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let n = 0;

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  /** A free, public, bookable event with a member rate and a standard rate. */
  async function freeEvent() {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Reading group", slug: `rg-${n++}`, startsAt: new Date(Date.now() + 7 * 86400000), published: true, bookingOpen: true })
      .returning();
    await db.insert(schema.eventTicketTypes).values([
      { eventId: ev!.id, label: "Member", pricePennies: 0, audience: "members", position: 0 },
      { eventId: ev!.id, label: "Standard", pricePennies: 0, audience: "public", position: 1 },
    ]);
    return ev!;
  }

  /** A signed-in member with a paid-up membership. */
  async function member() {
    const [m] = await db.insert(schema.members).values({ email: `holder-${n++}@example.com`, firstName: "Held", lastName: "Er" }).returning();
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: `full-${n++}`, name: "Full", pricePennies: 12000, billingInterval: "year" }).returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    return { id: m!.id, role: "member" as const };
  }

  const live = (eventId: string) =>
    db.select().from(schema.eventTickets).where(and(eq(schema.eventTickets.eventId, eventId), isNull(schema.eventTickets.cancelledAt)));

  it("a member's second booking is at the standard rate, and both places are theirs", async () => {
    const ev = await freeEvent();
    const actor = await member();

    expect(await events.bookEvent(actor, ev.id, { ticketLabel: "Member" })).toMatchObject({ ok: true, ticket: "Member" });
    expect(await events.bookEvent(actor, ev.id, { ticketLabel: "Standard" })).toMatchObject({ ok: true, ticket: "Standard" });
    const held = await events.ownTicketsFor(ev.id, actor.id);
    expect(held.count).toBe(2);
    expect(held.firstBookedAt).toBeInstanceOf(Date);

    // Cancelling the member-rate place gives the member rate back.
    const [first] = (await live(ev.id)).filter((t) => t.ticketType === "Member");
    await db.update(schema.eventTickets).set({ cancelledAt: new Date() }).where(eq(schema.eventTickets.id, first!.id));
    expect((await events.ownTicketsFor(ev.id, actor.id)).count).toBe(1);
    expect(await events.holdsMemberRate(ev.id, actor.id)).toBe(false);
  });

  it("refuses the member rate a second time", async () => {
    const ev = await freeEvent();
    const actor = await member();

    expect(await events.bookEvent(actor, ev.id, { ticketLabel: "Member" })).toMatchObject({ ok: true });
    expect(await events.bookEvent(actor, ev.id, { ticketLabel: "Member" })).toEqual({ ok: false, reason: "bad_ticket" });
    expect(await live(ev.id)).toHaveLength(1);
  });
});

// The online platform (0133). Harbour integrates with Zoom and nothing else, so
// "which platform" decides whether it creates the meeting or holds a link — and
// it is a FIELD now rather than being inferred from whether the link box was
// empty, which nothing on screen explained.
describe.skipIf(!hasDb)("online platform (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let m = 0;

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  async function online() {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Webinar", slug: `w-${m++}`, startsAt: new Date(Date.now() + 7 * 86400000), published: true, format: "online" })
      .returning();
    return ev!;
  }

  it("stores a known platform and refuses one it doesn't know", async () => {
    const ev = await online();
    const admin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };

    for (const p of ["zoom", "teams", "meet", "other"]) {
      const saved = await events.updateEvent(admin, ev.id, { onlinePlatform: p });
      expect(saved?.onlinePlatform, p).toBe(p);
    }
    // An unknown string is not stored as itself — the editor's select and
    // event-zoom's "is this ours to create" test must read the same set.
    const bogus = await events.updateEvent(admin, ev.id, { onlinePlatform: "skype-for-business" });
    expect(bogus?.onlinePlatform).toBeNull();
    // …and clearing it explicitly works, which is what an in-person event needs.
    const cleared = await events.updateEvent(admin, ev.id, { onlinePlatform: null });
    expect(cleared?.onlinePlatform).toBeNull();
  });
});
