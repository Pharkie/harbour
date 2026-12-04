import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * WHO A TICKET TYPE IS FOR (lib/ticket-audience.ts), asked by `bookEvent`.
 *
 * A conference sells three: Society members (any tier), Society student members (a
 * current membership on a training tier, checked against the account) and
 * anyone else. Another event sells a declared concession: anybody may book it
 * who ticks that they are eligible, and the place stores when.
 *
 * Every type is free so a permitted booking completes: Stripe is dormant here
 * and a chargeable one would be refused `payments_not_live` after the audience
 * check (event-member-pricing.integration.test.ts says the same).
 */
describe.skipIf(!hasDb)("ticket type audiences (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let events: typeof import("../../src/services/events.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let n = 0;

  const MEMBER = "00000000-0000-0000-0000-00000000c001";
  const STUDENT = "00000000-0000-0000-0000-00000000c002";
  const LAPSED_STUDENT = "00000000-0000-0000-0000-00000000c003";
  const NON_MEMBER = "00000000-0000-0000-0000-00000000c004";
  // Was a student, now a current member on the full tier: a member, not a
  // student member.
  const QUALIFIED = "00000000-0000-0000-0000-00000000c005";

  beforeAll(async () => {
    db = await getTestDb();
    events = await import("../../src/services/events.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: MEMBER, email: "full@example.com", firstName: "Fay", lastName: "Full" },
      { id: STUDENT, email: "student@example.com", firstName: "Sam", lastName: "Student" },
      { id: LAPSED_STUDENT, email: "lapsed@example.com", firstName: "Lou", lastName: "Lapsed" },
      { id: NON_MEMBER, email: "contact@example.com", firstName: "Nat", lastName: "Contact" },
      { id: QUALIFIED, email: "qualified@example.com", firstName: "Quin", lastName: "Qualified" },
    ]);
    const [full] = await db.insert(schema.membershipTiers).values({ slug: "audience-full", name: "Full", pricePennies: 12000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const [student] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "audience-student", name: "Student", pricePennies: 3500, billingInterval: "year", asksStillTraining: true })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values([
      { memberId: MEMBER, tierId: full!.id, status: "active" },
      { memberId: STUDENT, tierId: student!.id, status: "active" },
      { memberId: LAPSED_STUDENT, tierId: student!.id, status: "lapsed" },
      { memberId: QUALIFIED, tierId: student!.id, status: "lapsed" },
      { memberId: QUALIFIED, tierId: full!.id, status: "active" },
    ]);
  });

  async function conference() {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Conference", slug: `c-${n++}`, startsAt: new Date(Date.now() + 30 * 86400000), published: true, bookingOpen: true })
      .returning();
    await db.insert(schema.eventTicketTypes).values([
      { eventId: ev!.id, label: "Members", pricePennies: 0, audience: "members", position: 0 },
      { eventId: ev!.id, label: "Student members", pricePennies: 0, audience: "members", studentMembersOnly: true, position: 1 },
      { eventId: ev!.id, label: "Non-members", pricePennies: 0, audience: "public", position: 2 },
    ]);
    return ev!;
  }

  async function seminarWithConcession() {
    const [ev] = await db
      .insert(schema.events)
      .values({ title: "Seminar", slug: `s-${n++}`, startsAt: new Date(Date.now() + 30 * 86400000), published: true, bookingOpen: true })
      .returning();
    await db.insert(schema.eventTicketTypes).values([
      { eventId: ev!.id, label: "Standard", pricePennies: 0, audience: "public", position: 0 },
      { eventId: ev!.id, label: "Student / unwaged", pricePennies: 0, audience: "public", concession: true, position: 1 },
    ]);
    return ev!;
  }

  const placeOf = async (memberId: string) => {
    const [t] = await db
      .select({ label: schema.eventTickets.ticketType, declaredAt: schema.eventTickets.eligibilityDeclaredAt })
      .from(schema.eventTickets)
      .where(eq(schema.eventTickets.memberId, memberId));
    return t ?? null;
  };

  describe("Society student members", () => {
    it("a current Student-tier member books it", async () => {
      const ev = await conference();
      expect((await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Student members" })).ok).toBe(true);
      expect((await placeOf(STUDENT))?.label).toBe("Student members");
    });

    it("a signed-out visitor is refused as for a members' rate", async () => {
      const ev = await conference();
      expect(await events.bookEvent(null, ev.id, { ticketLabel: "Student members", attendeeEmail: "guest@example.com" })).toEqual({ ok: false, reason: "members_only" });
    });

    it("a signed-in non-member is refused", async () => {
      const ev = await conference();
      expect(await events.bookEvent({ id: NON_MEMBER, role: "member" }, ev.id, { ticketLabel: "Student members" })).toEqual({ ok: false, reason: "members_only" });
    });

    it("a member on another tier is refused, with its own reason", async () => {
      const ev = await conference();
      expect(await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Student members" })).toEqual({ ok: false, reason: "student_members_only" });
    });

    it("a lapsed student is refused", async () => {
      const ev = await conference();
      expect(await events.bookEvent({ id: LAPSED_STUDENT, role: "member" }, ev.id, { ticketLabel: "Student members" })).toEqual({ ok: false, reason: "members_only" });
    });

    it("a former student now on the full tier is a member, not a student member", async () => {
      const ev = await conference();
      expect(await events.bookEvent({ id: QUALIFIED, role: "member" }, ev.id, { ticketLabel: "Student members" })).toEqual({ ok: false, reason: "student_members_only" });
      expect((await events.bookEvent({ id: QUALIFIED, role: "member" }, ev.id, { ticketLabel: "Members" })).ok).toBe(true);
    });
  });

  describe("Society members and anyone", () => {
    it("a member on another tier books the members' rate", async () => {
      const ev = await conference();
      expect((await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Members" })).ok).toBe(true);
    });

    // : the first place is at the most specific rate the buyer
    // qualifies for.
    it("a student member is refused the general members' rate while the event has a student members' rate", async () => {
      const ev = await conference();
      const res = await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Members" });
      expect(res.ok).toBe(false);
      expect(await placeOf(STUDENT)).toBeNull();
    });

    it("a student member books the general members' rate where the event has no student one", async () => {
      const [ev] = await db
        .insert(schema.events)
        .values({ title: "Seminar", slug: `m-${n++}`, startsAt: new Date(Date.now() + 30 * 86400000), published: true, bookingOpen: true })
        .returning();
      await db.insert(schema.eventTicketTypes).values([
        { eventId: ev!.id, label: "Members", pricePennies: 0, audience: "members", position: 0 },
        { eventId: ev!.id, label: "Standard", pricePennies: 0, audience: "public", position: 1 },
      ]);
      expect((await events.bookEvent({ id: STUDENT, role: "member" }, ev!.id, { ticketLabel: "Members" })).ok).toBe(true);
    });

    it("a visitor is refused the members' rate and books the public one", async () => {
      const ev = await conference();
      expect(await events.bookEvent(null, ev.id, { ticketLabel: "Members", attendeeEmail: "guest@example.com" })).toEqual({ ok: false, reason: "members_only" });
      expect((await events.bookEvent(null, ev.id, { ticketLabel: "Non-members", attendeeEmail: "guest@example.com" })).ok).toBe(true);
    });

    it("a member may not take the public rate while a members' rate of theirs exists", async () => {
      const ev = await conference();
      expect(await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Non-members" })).toEqual({ ok: false, reason: "bad_ticket" });
    });

    it("where the only members' rate is the student one, a member on another tier books the public rate", async () => {
      const [ev] = await db
        .insert(schema.events)
        .values({ title: "Student evening", slug: `e-${n++}`, startsAt: new Date(Date.now() + 30 * 86400000), published: true, bookingOpen: true })
        .returning();
      await db.insert(schema.eventTicketTypes).values([
        { eventId: ev!.id, label: "Student members", pricePennies: 0, audience: "members", studentMembersOnly: true, position: 0 },
        { eventId: ev!.id, label: "Standard", pricePennies: 0, audience: "public", position: 1 },
      ]);
      expect((await events.bookEvent({ id: MEMBER, role: "member" }, ev!.id, { ticketLabel: "Standard" })).ok).toBe(true);
      expect(await events.bookEvent({ id: STUDENT, role: "member" }, ev!.id, { ticketLabel: "Standard" })).toEqual({ ok: false, reason: "bad_ticket" });
    });
  });

  it("a student rate with no places left opens the public rate to a student member, and the members' rate stays shut", async () => {
    const ev = await conference();
    await db.update(schema.eventTicketTypes).set({ maxPlaces: 0 }).where(eq(schema.eventTicketTypes.label, "Student members"));
    expect(await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Student members" })).toEqual({ ok: false, reason: "type_full" });
    expect((await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Members" })).ok).toBe(false);
    expect((await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Non-members" })).ok).toBe(true);
    // A member on another tier is untouched by it: their own rate, not the public one.
    expect(await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Non-members" })).toEqual({ ok: false, reason: "bad_ticket" });
  });

  describe("members' rates once per event", () => {
    it("a student member's second place is refused the student rate and books the public one", async () => {
      const ev = await conference();
      expect((await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Student members" })).ok).toBe(true);
      expect((await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Student members" })).ok).toBe(false);
      expect((await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Members" })).ok).toBe(false);
      expect((await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Non-members" })).ok).toBe(true);
    });

    it("a member's second place is refused the members' rate and books the public one", async () => {
      const ev = await conference();
      expect((await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Members" })).ok).toBe(true);
      expect((await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Members" })).ok).toBe(false);
      expect((await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Non-members" })).ok).toBe(true);
    });

    it("a member may book a declared concession, on a later place too", async () => {
      const ev = await seminarWithConcession();
      expect((await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Student / unwaged", eligibilityDeclared: true })).ok).toBe(true);
      expect((await events.bookEvent({ id: STUDENT, role: "member" }, ev.id, { ticketLabel: "Student / unwaged", eligibilityDeclared: true })).ok).toBe(true);
    });
  });

  describe("students and concessions, declared", () => {
    it("is refused without the declaration", async () => {
      const ev = await seminarWithConcession();
      expect(await events.bookEvent(null, ev.id, { ticketLabel: "Student / unwaged", attendeeEmail: "guest@example.com" })).toEqual({ ok: false, reason: "needs_declaration" });
      expect(await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Student / unwaged", eligibilityDeclared: false })).toEqual({ ok: false, reason: "needs_declaration" });
    });

    it("is booked by anyone who declares, and the place stores when", async () => {
      const ev = await seminarWithConcession();
      const before = Date.now();
      expect((await events.bookEvent({ id: NON_MEMBER, role: "member" }, ev.id, { ticketLabel: "Student / unwaged", eligibilityDeclared: true })).ok).toBe(true);
      const place = await placeOf(NON_MEMBER);
      expect(place?.label).toBe("Student / unwaged");
      expect(place?.declaredAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
    });

    it("an ordinary rate stores no declaration, even when one is sent", async () => {
      const ev = await seminarWithConcession();
      expect((await events.bookEvent({ id: NON_MEMBER, role: "member" }, ev.id, { ticketLabel: "Standard", eligibilityDeclared: true })).ok).toBe(true);
      expect((await placeOf(NON_MEMBER))?.declaredAt).toBeNull();
    });
  });

  it("the attendee list says who each place's rate was for, and that a declared one was confirmed", async () => {
    const ev = await seminarWithConcession();
    await events.bookEvent({ id: NON_MEMBER, role: "member" }, ev.id, { ticketLabel: "Student / unwaged", eligibilityDeclared: true });
    await events.bookEvent({ id: MEMBER, role: "member" }, ev.id, { ticketLabel: "Standard" });
    const { listAttendees } = await import("../../src/services/event-attendees.js");
    const list = await listAttendees({ id: "00000000-0000-0000-0000-00000000c0ff", role: "superadmin" }, ev.id);
    const by = new Map(list!.rows.map((r) => [r.memberId, r]));
    expect(by.get(NON_MEMBER)).toMatchObject({ audience: "declared", isConcession: true });
    expect(by.get(NON_MEMBER)?.declaredAt).not.toBeNull();
    expect(by.get(MEMBER)).toMatchObject({ audience: "anyone", isConcession: false, declaredAt: null });
  });
});
