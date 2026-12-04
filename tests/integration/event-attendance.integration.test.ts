import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Event attendance (Events→CPD phase 2): the default-on-pass, explicit tick/untick,
// and that getCertContext reports each holder's attendance. Needs a real Postgres.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("event attendance (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/cpd-certificates.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-0000000000aa", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/cpd-certificates.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  const seed = async (startsAt: Date) => {
    const [m1] = await db.insert(schema.members).values({ email: "a@example.com", firstName: "Aoi", lastName: "Att" }).returning();
    const [m2] = await db.insert(schema.members).values({ email: "b@example.com", firstName: "Bea", lastName: "Boo" }).returning();
    const [ev] = await db.insert(schema.events).values({ title: "CPD Day", slug: `cpd-${startsAt.getTime()}`, startsAt }).returning();
    // Each their own place: `member_id` is the person in it
    // (lib/event-attendance.ts `isOwnSeat`), as bookEvent writes it.
    await db.insert(schema.eventTickets).values([
      { eventId: ev!.id, memberId: m1!.id, attendeeEmail: m1!.email },
      { eventId: ev!.id, memberId: m2!.id, attendeeEmail: m2!.email },
    ]);
    return { ev: ev!, m1: m1!, m2: m2! };
  };

  it("defaults every holder to attended once the event has passed", async () => {
    const { ev } = await seed(new Date(Date.now() - 86_400_000)); // yesterday
    const ctx = await svc.getCertContext(admin, ev.id);
    expect(ctx?.passed).toBe(true);
    expect(ctx?.recipients).toHaveLength(2);
    expect(ctx?.recipients.every((r) => r.attended)).toBe(true);
  });

  it("does NOT default a future event (nobody has attended yet)", async () => {
    const { ev } = await seed(new Date(Date.now() + 86_400_000)); // tomorrow
    const ctx = await svc.getCertContext(admin, ev.id);
    expect(ctx?.passed).toBe(false);
    expect(ctx?.recipients.some((r) => r.attended)).toBe(false);
  });

  it("an explicit untick survives a later default pass (attendedAt marks it decided)", async () => {
    const { ev, m1, m2 } = await seed(new Date(Date.now() - 86_400_000));
    // Record m2 explicitly not attended.
    const attendees = await import("../../src/services/event-attendees.js");
    const [m2Place] = await db.select().from(schema.eventTickets).where(eq(schema.eventTickets.memberId, m2.id));
    await attendees.setTicketAttendance(admin, m2Place!.id, false);
    // The default-on-pass runs again on the next read — must not re-flip m2.
    const ctx = await svc.getCertContext(admin, ev.id);
    const by = Object.fromEntries((ctx?.recipients ?? []).map((r) => [r.memberId, r.attended]));
    expect(by[m1.id]).toBe(true);
    expect(by[m2.id]).toBe(false);
  });

  it("lists + generates a member's own certificate for an attended CPD event only", async () => {
    const [m] = await db.insert(schema.members).values({ email: "c@example.com", firstName: "Cara", lastName: "Cert" }).returning();
    const past = new Date(Date.now() - 86_400_000);
    const future = new Date(Date.now() + 86_400_000);
    const [cpdPast] = await db.insert(schema.events).values({ title: "CPD past", slug: "cpd-past", startsAt: past, cpdHours: 6 }).returning();
    const [noCpd] = await db.insert(schema.events).values({ title: "Social", slug: "social", startsAt: past, cpdHours: null }).returning();
    const [cpdFuture] = await db.insert(schema.events).values({ title: "CPD future", slug: "cpd-future", startsAt: future, cpdHours: 4 }).returning();
    await db.insert(schema.eventTickets).values([
      { eventId: cpdPast!.id, memberId: m!.id, attendeeEmail: m!.email }, // attended-by-default (past, CPD)
      { eventId: noCpd!.id, memberId: m!.id, attendeeEmail: m!.email }, // past but no CPD value
      { eventId: cpdFuture!.id, memberId: m!.id, attendeeEmail: m!.email }, // CPD but not yet attended
    ]);
    const member = { id: m!.id, role: "member" as const };

    const certs = await svc.listOwnCpdCertificates(member);
    expect(certs.map((c) => c.eventId)).toEqual([cpdPast!.id]); // only the attended CPD past event
    expect(certs[0]!.hours).toBe(6);

    expect(await svc.getOwnCertFile(member, cpdPast!.id)).toBeInstanceOf(Uint8Array); // a real PDF
    expect(await svc.getOwnCertFile(member, cpdFuture!.id)).toBeNull(); // not attended yet
    expect(await svc.getOwnCertFile(member, noCpd!.id)).toBeNull(); // no CPD value
    expect(await svc.getOwnCertFile({ id: admin.id, role: "member" as const }, cpdPast!.id)).toBeNull(); // not their ticket
  });

  it("🛑 offers no certificate for a place the member gave back", async () => {
    // A past CPD event, never marked: every live place counts as attended on
    // read. A CANCELLED place does not (lib/event-attendance.ts), or a member
    // who cancelled would be offered the certificate for a day they were not
    // there.
    const [m] = await db.insert(schema.members).values({ email: "gone@example.com", firstName: "Gil", lastName: "Gone" }).returning();
    const [both] = await db.insert(schema.members).values({ email: "both@example.com", firstName: "Bo", lastName: "Both" }).returning();
    const past = new Date(Date.now() - 86_400_000);
    const [ev] = await db.insert(schema.events).values({ title: "CPD given back", slug: "cpd-given-back", startsAt: past, cpdHours: 3 }).returning();
    const cancelledAt = new Date(Date.now() - 7 * 86_400_000);
    await db.insert(schema.eventTickets).values([
      { eventId: ev!.id, memberId: m!.id, attendeeEmail: m!.email, cancelledAt },
      // Two bookings, one given back and one used. Still certificated,
      // whichever row the planner returns.
      { eventId: ev!.id, memberId: both!.id, attendeeEmail: both!.email, cancelledAt },
      { eventId: ev!.id, memberId: both!.id, attendeeEmail: both!.email },
    ]);

    const gone = { id: m!.id, role: "member" as const };
    expect(await svc.listOwnCpdCertificates(gone)).toEqual([]);
    expect(await svc.getOwnCertFile(gone, ev!.id)).toBeNull();

    const kept = { id: both!.id, role: "member" as const };
    expect((await svc.listOwnCpdCertificates(kept)).map((c) => c.eventId)).toEqual([ev!.id]);
    expect(await svc.getOwnCertFile(kept, ev!.id)).toBeInstanceOf(Uint8Array);
  });

  it("pre-fills the renewal cycle with attended Society-event CPD (idempotent + non-removable)", async () => {
    const accr = await import("../../src/services/accreditation.js");
    const [m] = await db.insert(schema.members).values({ email: "p@example.com", firstName: "Pat", lastName: "Pre", ukcpRegistered: true }).returning();
    // 🛑 AND AN ACTUAL MEMBERSHIP. A registration the Society ADMINISTERS follows
    // membership (services/accreditation.ts canRenewOwnUkcpRegistration). The
    // `ukcpRegistered` flag says the Society administers their registration; it
    // does not say they are a member, and the renewal needs both.
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "attendance-cpd-tier", name: "Full member", pricePennies: 12000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    const member = { id: m!.id, role: "member" as const };

    // DERIVED, not hardcoded: `startOwnAccreditation` refuses anything outside
    // startableRegistrationYears("june") — "the cycle just finished, and the one
    // being lived in" — so a fixed year goes stale every June. Take the
    // just-finished cycle and date the event inside it.
    const year = accr.startableRegistrationYears("june")[0]!;
    // The cycle is 1 Jun (year-1) – 31 May (year); accreditation.ts's own
    // cycleRange isn't exported, so this restates the boundary rather than
    // widening that module's surface for a test. One month in: inside the cycle
    // and safely in the past, so attendance defaults on.
    const eventAt = new Date(Date.UTC(year - 1, 6, 1));

    // An attended CPD event (type 2 = Category A, 6h) dated in that cycle.
    const [ev] = await db.insert(schema.events).values({ title: "Autumn CPD", slug: "autumn-cpd", startsAt: eventAt, cpdActivityType: 2, cpdHours: 6 }).returning();
    await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId: m!.id, attendeeEmail: m!.email }); // attended-by-default (past)

    const view = await accr.startOwnAccreditation(member, year);
    const eventLines = (view?.cpd ?? []).filter((e) => e.eventSourced);
    expect(eventLines).toHaveLength(1);
    expect(eventLines[0]!.hours).toBe(6);
    expect(eventLines[0]!.type).toBe(2);
    expect(view!.cpdTotals.categoryA).toBeGreaterThanOrEqual(6); // counted in the A total

    // Idempotent — re-opening doesn't duplicate.
    const reopened = await accr.getOwnAccreditation(member, year);
    expect((reopened?.cpd ?? []).filter((e) => e.eventSourced)).toHaveLength(1);

    // Non-removable — deleting an event-sourced line is a no-op.
    const after = await accr.deleteOwnCpdEntry(member, view!.id, eventLines[0]!.id);
    expect((after?.cpd ?? []).filter((e) => e.eventSourced)).toHaveLength(1);
  });

  // 🛑 A GUEST'S PLACE IS NOT THE BOOKER'S ATTENDANCE. An older booking of
  // several places has each named guest on their own record, so the guest's
  // attendance is the guest's, never the booker's. Arranged here as such a
  // booking is: one payment, a place each.
  describe("an older booking for the member and a guest", () => {
    const book = async (opts: { startsAt?: Date; cpdActivityType?: number } = {}) => {
      const [booker] = await db.insert(schema.members).values({ email: "host@example.com", firstName: "Hana", lastName: "Host", ukcpRegistered: true }).returning();
      const [gus] = await db.insert(schema.members).values({ email: "gus@example.com", firstName: "Gus", lastName: "Guest", filingState: "contact" }).returning();
      const [ev] = await db
        .insert(schema.events)
        .values({ title: "CPD with a guest", slug: "cpd-with-a-guest", startsAt: opts.startsAt ?? new Date(Date.now() - 86_400_000), cpdHours: 3, cpdActivityType: opts.cpdActivityType ?? null, published: true })
        .returning();
      const [paid] = await db.insert(schema.contributions).values({ memberId: booker!.id, type: "event_ticket", amountPennies: 0, status: "succeeded", metadata: { eventId: ev!.id, ticket: "Free place", quantity: 2 } }).returning();
      const [own, guest] = await db
        .insert(schema.eventTickets)
        .values([
          { eventId: ev!.id, memberId: booker!.id, contributionId: paid!.id, attendeeName: "Hana Host", attendeeEmail: "host@example.com", ticketType: "Free place", pricePennies: 0 },
          { eventId: ev!.id, memberId: gus!.id, contributionId: paid!.id, attendeeName: "Gus Guest", attendeeEmail: "gus@example.com", ticketType: "Free place", pricePennies: 0 },
        ])
        .returning();
      return { ev: ev!, booker: booker!, own: own!, guest: guest!, gus: gus! };
    };
    const mark = (ticketId: string, attended: boolean) => db.update(schema.eventTickets).set({ attended, attendedAt: new Date() }).where(eq(schema.eventTickets.id, ticketId));

    it("the guest came and the booker did not: no certificate for the booker, one for the guest", async () => {
      const { ev, booker, own, guest, gus } = await book();
      await mark(own.id, false);
      await mark(guest.id, true);
      const member = { id: booker.id, role: "member" as const };

      const ctx = await svc.getCertContext(admin, ev.id);
      expect(ctx?.recipients.find((r) => r.memberId === booker.id)?.attended ?? false).toBe(false);
      expect(ctx?.recipients.find((r) => r.memberId === gus.id)?.attended).toBe(true);
      expect(await svc.listOwnCpdCertificates(member)).toEqual([]);
      expect(await svc.getOwnCertFile(member, ev.id)).toBeNull();
    });

    it("the renewal's CPD pre-fill does not count the guest's place", async () => {
      const accr = await import("../../src/services/accreditation.js");
      const year = accr.startableRegistrationYears("june")[0]!;
      const { booker, own, guest } = await book({ startsAt: new Date(Date.UTC(year - 1, 6, 1)), cpdActivityType: 2 });
      await mark(own.id, false);
      await mark(guest.id, true);
      const [tier] = await db.insert(schema.membershipTiers).values({ slug: "guest-cpd-tier", name: "Full member", pricePennies: 12000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
      await db.insert(schema.memberships).values({ memberId: booker.id, tierId: tier!.id, status: "active" });

      const view = await accr.startOwnAccreditation({ id: booker.id, role: "member" }, year);
      expect((view?.cpd ?? []).filter((e) => e.eventSourced)).toEqual([]);
    });
  });
});
