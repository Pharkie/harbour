import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// A non-member booking find-or-creates a lightweight PERSON (members row, no
// membership, no marketing consent) and links the ticket to it — so attendees carry
// one identity across events and are reachable by the attend reminder / messages.
describe.skipIf(!hasDb)("event booking → person (integration)", () => {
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

  async function freeEvent() {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Talk", slug: `t-${n++}`, startsAt: new Date(Date.now() + 7 * 86400000), published: true, bookingOpen: true })
      .returning();
    await db.insert(schema.eventTicketTypes).values({ eventId: ev!.id, label: "Standard", pricePennies: 0, audience: "public", position: 0 });
    return ev!;
  }

  it("a non-member booking creates a person (no membership, no marketing consent) and links the ticket", async () => {
    const ev = await freeEvent();
    const res = await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeName: "Jane Smith", attendeeEmail: "Jane@Example.com" });
    expect(res.ok).toBe(true);

    const people = await db.select().from(schema.members).where(eq(schema.members.email, "jane@example.com"));
    expect(people).toHaveLength(1);
    expect(people[0]!.firstName).toBe("Jane");
    expect(people[0]!.lastName).toBe("Smith");
    expect(people[0]!.marketingOptIn).toBe(false); // no consent from a booking
    // No membership row → not a Society member (excluded from member-only surfaces).
    const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, people[0]!.id));
    expect(ms).toHaveLength(0);
    // The ticket links to the person.
    const tickets = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev.id));
    expect(tickets[0]!.memberId).toBe(people[0]!.id);
  });

  // A signed-out booking finds or makes a person by the address typed and emails
  // it, so junk text and an over-long name are refused before anything is written.
  it("a signed-out booking refuses an address that is not an email, and an over-long name", async () => {
    const ev = await freeEvent();
    const before = (await db.select().from(schema.members)).length;

    const junk = await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeName: "Jane Smith", attendeeEmail: "not-an-email" });
    expect(junk).toEqual({ ok: false, reason: "bad_email" });

    const longName = await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeName: "J".repeat(201), attendeeEmail: "jane@example.com" });
    expect(longName).toEqual({ ok: false, reason: "bad_name" });

    expect((await db.select().from(schema.members)).length).toBe(before);
    expect(await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev.id))).toHaveLength(0);

    const good = await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeName: "J".repeat(200), attendeeEmail: "jane@example.com" });
    expect(good.ok).toBe(true);
  });

  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };

  it("a booked non-member appears in the People list as an Event attendee, with no tier", async () => {
    const membersSvc = await import("../../src/services/members.js");
    const ev = await freeEvent();
    await events.bookEvent(null, ev.id, { ticketLabel: "Standard", attendeeName: "Jane Smith", attendeeEmail: "jane@example.com" });
    const list = await membersSvc.listMembers(admin);
    const jane = list.find((p) => p.email === "jane@example.com");
    expect(jane).toBeTruthy();
    expect(jane!.status).toBe("Event attendee");
    expect(jane!.tier).toBeNull();
  });

  // Every non-deleted person is in People: People records people, of all
  // different kinds.
  it("a bare person (no membership, no ticket) is in the People list; a deleted one is not", async () => {
    const membersSvc = await import("../../src/services/members.js");
    await db.insert(schema.members).values({ email: "bare@example.com", firstName: "Bare", lastName: "Person" });
    await db.insert(schema.members).values({ email: "gone@example.com", firstName: "Gone", lastName: "Person", deletedAt: new Date() });
    const list = await membersSvc.listMembers(admin);
    expect(list.find((p) => p.email === "bare@example.com")).toBeTruthy();
    expect(list.find((p) => p.email === "gone@example.com")).toBeUndefined();
  });
});
