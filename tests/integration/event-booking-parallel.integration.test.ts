import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The member rate and the committee's free place are once per person per event.
// Presses that arrive together (several tabs) must not each get one.
describe.skipIf(!hasDb)("booking presses in parallel (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let n = 0;
  const PRESSES = 6;

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });
  beforeEach(async () => resetDb());

  async function event(memberPennies: number | null) {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Reading group", slug: `par-${n++}`, startsAt: new Date(Date.now() + 7 * 86400000), published: true, bookingOpen: true })
      .returning();
    if (memberPennies != null) await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Member", pricePennies: memberPennies, audience: "members", position: 0 });
    await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: 4500, audience: "public", position: 1 });
    return ev!;
  }

  async function member() {
    const [m] = await db.insert(schema.members).values({ email: `par-${n++}@example.com`, firstName: "Par", lastName: "Allel" }).returning();
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: `full-${n++}`, name: "Full", pricePennies: 12000, billingInterval: "year" }).returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    return { id: m!.id, role: "member" as const };
  }

  const live = (eventId: string) =>
    db.select().from(schema.eventTickets).where(and(eq(schema.eventTickets.eventId, eventId), isNull(schema.eventTickets.cancelledAt)));

  it("paid member rate pressed in several tabs gives one place; the rest are told to try again", async () => {
    const ev = await event(3000);
    const actor = await member();

    const results = await Promise.all(Array.from({ length: PRESSES }, () => events.bookEvent(actor, ev.id, { ticketLabel: "Member" })));

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "payment_unavailable")).toBe(true);
    expect((await live(ev.id)).filter((t) => t.ticketType === "Member")).toHaveLength(1);
  });

  it("a hold with no Session made just now is unknown; one older than the window is released", async () => {
    const ev = await event(3000);
    const actor = await member();
    const first = await events.bookEvent(actor, ev.id, { ticketLabel: "Member" });
    expect(first.ok).toBe(true);
    expect(await events.bookEvent(actor, ev.id, { ticketLabel: "Member" })).toEqual({ ok: false, reason: "payment_unavailable" });
    expect((await live(ev.id)).filter((t) => t.ticketType === "Member")).toHaveLength(1);

    await db.update(schema.contributions).set({ createdAt: new Date(Date.now() - 5 * 60_000) });
    expect((await events.bookEvent(actor, ev.id, { ticketLabel: "Member" })).ok).toBe(true);
    expect((await live(ev.id)).filter((t) => t.ticketType === "Member")).toHaveLength(1);
  });

  it("a Member press and a Standard press at once never leave two member-rate places", async () => {
    const ev = await event(3000);
    const actor = await member();
    const results = await Promise.all([
      events.bookEvent(actor, ev.id, { ticketLabel: "Member" }),
      events.bookEvent(actor, ev.id, { ticketLabel: "Standard" }),
      events.bookEvent(actor, ev.id, { ticketLabel: "Member" }),
      events.bookEvent(actor, ev.id, { ticketLabel: "Standard" }),
    ]);
    expect(results.some((r) => r.ok)).toBe(true);
    expect((await live(ev.id)).filter((t) => t.ticketType === "Member").length).toBeLessThanOrEqual(1);
  });

  it("the committee's free place pressed in parallel on a members' tier is free once", async () => {
    const ev = await event(3000);
    const actor = await member();
    const [pos] = await db.insert(schema.committeePositions).values({ title: "Chair", grouping: "exec" }).returning({ id: schema.committeePositions.id });
    await db.insert(schema.committeeAppointments).values({ positionId: pos!.id, memberId: actor.id });

    const results = await Promise.all(Array.from({ length: PRESSES }, () => events.bookEvent(actor, ev.id, { ticketLabel: "Member" })));

    const freeOnes = (await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev.id))).filter((t) => t.pricePennies === 0);
    expect(results.some((r) => r.ok)).toBe(true);
    expect(freeOnes.length).toBeLessThanOrEqual(1);
  });

  it("the committee's free place pressed in parallel is free once; the rest are charged", async () => {
    const ev = await event(null);
    const actor = await member();
    const [pos] = await db.insert(schema.committeePositions).values({ title: "Chair", grouping: "exec" }).returning({ id: schema.committeePositions.id });
    await db.insert(schema.committeeAppointments).values({ positionId: pos!.id, memberId: actor.id });

    const results = await Promise.all(Array.from({ length: PRESSES }, () => events.bookEvent(actor, ev.id, { ticketLabel: "Standard" })));

    expect(results.every((r) => r.ok)).toBe(true);
    const free = results.filter((r) => r.ok && r.chargeablePennies === 0);
    expect(free).toHaveLength(1);
    expect(await live(ev.id)).toHaveLength(PRESSES);
  });
});
