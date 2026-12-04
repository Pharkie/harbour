import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// The attendee list (§84) and the booking that fills it (§85). Needs a real
// Postgres, because everything under test here is a join or a count.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("event attendees (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let attendees: typeof import("../../src/services/event-attendees.js");
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-0000000000aa", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    attendees = await import("../../src/services/event-attendees.js");
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  /** The three kinds of person a door list holds: a current member, a FORMER
   *  member (a membership row, ended), and somebody who has never had one. The
   *  middle one is the case the test below is about. */
  const seed = async (startsAt: Date) => {
    const [member] = await db.insert(schema.members).values({ email: "m@example.com", firstName: "Joan", lastName: "Bardwell" }).returning();
    const [contact] = await db.insert(schema.members).values({ email: "c@example.com", firstName: "Maria", lastName: "Dellow", filingState: "contact" }).returning();
    const [former] = await db.insert(schema.members).values({ email: "f@example.com", firstName: "Lena", lastName: "Prior" }).returning();
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "full", name: "Full", pricePennies: 9000 }).returning();
    await db.insert(schema.memberships).values({ memberId: member!.id, tierId: tier!.id, status: "active" });
    await db.insert(schema.memberships).values({ memberId: former!.id, tierId: tier!.id, status: "lapsed" });
    const [ev] = await db.insert(schema.events).values({ title: "Time and the clinic", slug: `att-${startsAt.getTime()}`, startsAt, capacity: 10, published: true }).returning();
    await db.insert(schema.eventTicketTypes).values([
      { eventId: ev!.id, label: "Member", pricePennies: 3000, audience: "members", position: 0 },
      { eventId: ev!.id, label: "Standard", pricePennies: 4500, position: 1 },
      { eventId: ev!.id, label: "Student / concession", pricePennies: 1500, concession: true, position: 2 },
      // A free tier, so the booking tests below exercise bookEvent rather than
      // its `payments_not_live` guard: Stripe is dormant in test, and a paid
      // booking is refused before it writes anything.
      { eventId: ev!.id, label: "Free place", pricePennies: 0, position: 3 },
    ]);
    return { ev: ev!, member: member!, contact: contact!, former: former! };
  };

  it("counts the room, and each need travels with its row", async () => {
    const { ev, member, contact } = await seed(new Date(Date.now() + 86_400_000));
    await db.insert(schema.eventTickets).values([
      { eventId: ev.id, memberId: member.id, attendeeName: "Joan Bardwell", ticketType: "Member", accessNeeds: "Large print handouts. Hearing loop needed." },
      { eventId: ev.id, memberId: contact.id, attendeeName: "Maria Dellow", ticketType: "Standard" },
      // Places with nobody on them: known only by the name typed for them.
      { eventId: ev.id, memberId: null, attendeeName: "Sam Guest", ticketType: "Student / concession", accessNeeds: "Step-free access." },
      { eventId: ev.id, memberId: null, attendeeName: "Gone Away", ticketType: "Member", cancelledAt: new Date() },
    ]);

    const list = await attendees.listAttendees(admin, ev.id);
    expect(list).not.toBeNull();
    // Cancelled bookings are listed and flagged, but they are not in the room:
    // no count that describes the event may include them.
    expect(list!.counts.booked).toBe(3);
    expect(list!.counts.cancelled).toBe(1);
    expect(list!.counts.placesLeft).toBe(7);
    expect(list!.counts.members).toBe(1);
    expect(list!.counts.nonMembers).toBe(2);
    expect(list!.counts.concessions).toBe(1);
    expect(list!.counts.withAccessNeeds).toBe(2);
    // The need itself travels with the row, so the column never has to be a flag.
    expect(list!.rows.find((r) => r.name === "Sam Guest")?.accessNeeds).toBe("Step-free access.");
    // Surname order, cancelled last.
    expect(list!.rows.map((r) => r.name)).toEqual(["Joan Bardwell", "Maria Dellow", "Sam Guest", "Gone Away"]);
  });

  /**
   * 🛑 "MEMBER" MEANS AN ACTIVE, PAYING, CURRENT MEMBER. Lapsed does not count;
   * archived and erased do not count.
   *
   * Counting `exists(a membership row)` with no status would stand somebody who
   * let their membership go in 2019 in the Members column beside the person who
   * renewed last week, and the one figure on this screen that says who is in the
   * room on what terms would be wrong in the direction that flatters the Society.
   */
  it("counts a FORMER member among the non-members", async () => {
    const { ev, member, former } = await seed(new Date(Date.now() + 86_400_000));
    await db.insert(schema.eventTickets).values([
      { eventId: ev.id, memberId: member.id, attendeeName: "Joan Bardwell", ticketType: "Member" },
      { eventId: ev.id, memberId: former.id, attendeeName: "Lena Prior", ticketType: "Standard" },
    ]);

    const list = await attendees.listAttendees(admin, ev.id);
    expect(list!.counts.members).toBe(1);
    expect(list!.counts.nonMembers).toBe(1);
    expect(list!.rows.find((r) => r.name === "Lena Prior")?.isMember).toBe(false);
    expect(list!.rows.find((r) => r.name === "Joan Bardwell")?.isMember).toBe(true);
  });

  it("a past event reports attendance and what is still owed a certificate", async () => {
    const { ev, member, contact } = await seed(new Date(Date.now() - 86_400_000));
    await db.insert(schema.eventTickets).values([
      { eventId: ev.id, memberId: member.id, attendeeName: "Joan Bardwell", attendeeEmail: member.email, ticketType: "Member", attended: true, attendedAt: new Date() },
      { eventId: ev.id, memberId: contact.id, attendeeName: "Maria Dellow", attendeeEmail: contact.email, ticketType: "Standard", attended: false, attendedAt: new Date() },
    ]);
    const list = await attendees.listAttendees(admin, ev.id);
    expect(list!.event.past).toBe(true);
    expect(list!.counts.attended).toBe(1);
    expect(list!.counts.noShows).toBe(1);
    expect(list!.counts.certificatesDue).toBe(1);
  });

  it("a certificate already issued is no longer DUE", async () => {
    const { ev, member } = await seed(new Date(Date.now() - 86_400_000));
    await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: member.id, attendeeName: "Joan Bardwell", attendeeEmail: member.email, ticketType: "Member", attended: true, attendedAt: new Date() });
    await db.insert(schema.cpdCertificateNumbers).values({ eventId: ev.id, memberId: member.id, year: 2026, seq: 1, number: "EXS/2026/0001" });
    const list = await attendees.listAttendees(admin, ev.id);
    expect(list!.counts.attended).toBe(1);
    expect(list!.counts.certificatesDue).toBe(0);
    expect(list!.rows[0]!.certificateIssued).toBe(true);
  });

  it("ticks ONE seat, not the person — a party of three may be two short", async () => {
    const { ev, member } = await seed(new Date(Date.now() + 86_400_000));
    const rows = await db
      .insert(schema.eventTickets)
      .values([
        { eventId: ev.id, memberId: member.id, attendeeName: "Joan Bardwell", ticketType: "Member" },
        { eventId: ev.id, memberId: null, attendeeName: "Their guest", ticketType: "Member" },
      ])
      .returning({ id: schema.eventTickets.id });

    expect(await attendees.setTicketAttendance(admin, rows[0]!.id, true)).toBe(true);
    const list = await attendees.listAttendees(admin, ev.id);
    const by = Object.fromEntries(list!.rows.map((r) => [r.name, r.attended]));
    expect(by["Joan Bardwell"]).toBe(true);
    expect(by["Their guest"]).toBe(false);
  });

  it("refuses to mark a cancelled booking as attended", async () => {
    const { ev, member } = await seed(new Date(Date.now() + 86_400_000));
    const [t] = await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: member.id, ticketType: "Member", cancelledAt: new Date() }).returning({ id: schema.eventTickets.id });
    expect(await attendees.setTicketAttendance(admin, t!.id, true)).toBe(false);
  });

  describe("what a booking writes (§85)", () => {
    // Nobody signed in — the actor a public booking arrives with.
    const guest = null;

    it("a non-member booker becomes a CONTACT, matched on email the second time", async () => {
      const { ev } = await seed(new Date(Date.now() + 86_400_000));
      const first = await events.bookEvent(guest, ev.id, { ticketLabel: "Free place", attendeeName: "Ada Guest", attendeeEmail: "Ada@Example.com" });
      expect(first.ok).toBe(true);
      // Same person, different capitalisation, second event — one record, not two.
      const second = await events.bookEvent(guest, ev.id, { ticketLabel: "Free place", attendeeName: "Ada Guest", attendeeEmail: "ada@example.com" });
      expect(second.ok).toBe(true);

      const people = await db.select({ id: schema.members.id, filingState: schema.members.filingState }).from(schema.members);
      const created = people.filter((p) => p.filingState === "contact");
      // One contact from the two bookings (the seeded contact is the other).
      expect(created).toHaveLength(2);
      const list = await attendees.listAttendees(admin, ev.id);
      expect(list!.counts.booked).toBe(2);
      expect(new Set(list!.rows.map((r) => r.memberId)).size).toBe(1);
      expect(list!.counts.nonMembers).toBe(2);
    });

    it("never seats a booking on a DELETED record, whatever address it still holds", async () => {
      // The losing side of a merge is the one deleted record there is: its
      // address is tombstoned, and that tombstone is still a row with an
      // `email`. A match that ignored `deleted_at` would seat a booking under it
      // on a person nobody can see, merge, or erase.
      const merge = await import("../../src/services/member-merge.js");
      const { ev } = await seed(new Date(Date.now() + 86_400_000));
      const [keep] = await db.insert(schema.members).values({ email: "keep@example.com", firstName: "Kit", lastName: "Keep" }).returning();
      const [gone] = await db.insert(schema.members).values({ email: "gone@example.com", firstName: "Kit", lastName: "Keep" }).returning();
      await merge.mergeMembers(admin, keep!.id, gone!.id);
      const [tomb] = await db.select({ email: schema.members.email, deletedAt: schema.members.deletedAt }).from(schema.members).where(eq(schema.members.id, gone!.id));
      expect(tomb!.deletedAt).not.toBeNull();

      await events.bookEvent(guest, ev.id, { ticketLabel: "Free place", attendeeName: "Kit Keep", attendeeEmail: tomb!.email }).catch(() => undefined);
      const seats = await db.select({ memberId: schema.eventTickets.memberId }).from(schema.eventTickets).where(eq(schema.eventTickets.eventId, ev.id));
      expect(seats.filter((t) => t.memberId === gone!.id)).toEqual([]);
    });

    it("stores the booker's access need on their seat", async () => {
      const { ev } = await seed(new Date(Date.now() + 86_400_000));
      await events.bookEvent(guest, ev.id, { ticketLabel: "Free place", attendeeName: "Ada Guest", attendeeEmail: "ada@example.com", accessNeeds: "  Step-free access.  " });
      const list = await attendees.listAttendees(admin, ev.id);
      expect(list!.rows[0]!.accessNeeds).toBe("Step-free access.");
    });
  });
});
