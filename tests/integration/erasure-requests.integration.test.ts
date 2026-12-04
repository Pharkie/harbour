import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Logging an erasure request (design Rev B §30, §41).
//
// THE TEST THAT MATTERS IS THE ARCHIVE ONE. Logging a request archives the record
// immediately and that is not a convenience — while a request is open, the person
// must leave the public directory and every mailing at once. Doing nothing until
// the erasure is executed means the Society goes on publishing and mailing
// somebody who has asked to be forgotten, which is the worst of both.

describe.skipIf(!hasDb)("erasure requests (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/erasure-requests.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let actor: { id: string; role: "superadmin" };
  let memberId: string;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/erasure-requests.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db.insert(schema.members).values({ email: "office@example.org", firstName: "Ruth", lastName: "Elliott" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };
    const [m] = await db
      .insert(schema.members)
      .values({ email: "ada@example.org", firstName: "Ada", lastName: "Lovelace", directoryOptIn: true, marketingOptIn: true })
      .returning({ id: schema.members.id });
    memberId = m!.id;
  });

  it("ARCHIVES THE RECORD IMMEDIATELY, out of the directory and every mailing", async () => {
    await svc.logErasureRequest(actor, memberId, { receivedAt: new Date("2026-08-03T09:00:00Z"), arrivedVia: "email" });
    const [m] = await db
      .select({ filingState: schema.members.filingState, directoryOptIn: schema.members.directoryOptIn, marketingOptIn: schema.members.marketingOptIn, reason: schema.members.archivedReason })
      .from(schema.members)
      .where(eq(schema.members.id, memberId));
    expect(m!.filingState).toBe("archived");
    expect(m!.directoryOptIn).toBe(false);
    expect(m!.marketingOptIn).toBe(false);
    expect(m!.reason).toBe("Erasure request logged");
  });

  it("decides once what logging does to a live record: archived after it ends only where the job will", async () => {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    expect(await svc.erasureArchiveOutlook(memberId)).toBeNull();
    const [row] = await db
      .insert(schema.memberships)
      .values({ memberId, tierId: tier!.id, status: "cancelled", cancelAt: new Date(Date.now() + 60 * 86_400_000), currentPeriodEnd: new Date(Date.now() + 60 * 86_400_000) })
      .returning({ id: schema.memberships.id });
    expect(await svc.erasureArchiveOutlook(memberId)).toBe("ending");
    // A staff role: the auto-archive never archives one, so no promise.
    await db.insert(schema.memberRoles).values({ memberId, role: "events_admin" });
    expect(await svc.erasureArchiveOutlook(memberId)).toBe("live");
    await db.delete(schema.memberRoles).where(eq(schema.memberRoles.memberId, memberId));
    // Renews by card.
    await db.update(schema.memberships).set({ status: "active", renewalType: "auto", cancelAt: null, stripeSubscriptionId: "sub_test_renews" }).where(eq(schema.memberships.id, row!.id));
    expect(await svc.erasureArchiveOutlook(memberId)).toBe("live");
    await db.update(schema.memberships).set({ status: "pending", stripeSubscriptionId: null }).where(eq(schema.memberships.id, row!.id));
    expect(await svc.erasureArchiveOutlook(memberId)).toBe("pending");
    // Cancelled with a date on a tier that never expires: the job still
    // archives it after the date.
    const [honorary] = await db.insert(schema.membershipTiers).values({ slug: "honorary", name: "Honorary", pricePennies: 0, billingInterval: "" }).returning({ id: schema.membershipTiers.id });
    await db.update(schema.memberships).set({ status: "cancelled", renewalType: "manual", tierId: honorary!.id, cancelAt: new Date(Date.now() + 60 * 86_400_000) }).where(eq(schema.memberships.id, row!.id));
    expect(await svc.erasureArchiveOutlook(memberId)).toBe("ending");
  });

  it("clocks one CALENDAR month from arrival, not thirty days", async () => {
    // 31 January + one month is 28 February, not 2 March. A 30-day
    // approximation quietly lengthens the period in a 31-day month, which is
    // the wrong direction to be wrong in for a statutory deadline.
    expect(svc.dueDateFor(new Date("2026-01-31T00:00:00Z")).toISOString().slice(0, 10)).toBe("2026-02-28");
    expect(svc.dueDateFor(new Date("2026-08-03T00:00:00Z")).toISOString().slice(0, 10)).toBe("2026-09-03");
    // A leap February still clamps, to the 29th.
    expect(svc.dueDateFor(new Date("2028-01-31T00:00:00Z")).toISOString().slice(0, 10)).toBe("2028-02-29");
    // 30-day months clamp too: 31 March + one month is 30 April.
    expect(svc.dueDateFor(new Date("2026-03-31T00:00:00Z")).toISOString().slice(0, 10)).toBe("2026-04-30");
  });

  it("runs the clock from ARRIVAL, not from when it was logged", async () => {
    // Requests get logged days after they land. A due date computed from "now"
    // would silently grant the Society time it does not have.
    const arrived = new Date("2026-08-01T09:00:00Z");
    const req = await svc.logErasureRequest(actor, memberId, { receivedAt: arrived, arrivedVia: "letter" });
    expect(req.receivedAt.slice(0, 10)).toBe("2026-08-01");
    expect(req.dueAt.slice(0, 10)).toBe("2026-09-01");
  });

  it("records who logged it, without pretending to assign the duty", async () => {
    const req = await svc.logErasureRequest(actor, memberId, { receivedAt: new Date(), arrivedVia: "telephone" });
    expect(req.loggedByLabel).toBe("Ruth Elliott");
  });

  it("refuses an arrival route that isn't on the list", async () => {
    await expect(svc.logErasureRequest(actor, memberId, { receivedAt: new Date(), arrivedVia: "carrier pigeon" })).rejects.toThrow();
    const rows = await db.select().from(schema.erasureRequests);
    expect(rows).toHaveLength(0);
  });

  it("keeps the request — and the person's name — after the record is erased", async () => {
    // The row is the evidence the request was actioned. Cascading it away would
    // destroy that proof at the exact moment it becomes useful, so member_id is
    // `set null` and the label is snapshotted (same decision as audit_log).
    await svc.logErasureRequest(actor, memberId, { receivedAt: new Date("2026-08-03T09:00:00Z"), arrivedVia: "third_party", covers: "Also her husband's record" });
    const erase = await import("../../src/services/member-erase.js");
    expect(await erase.eraseMember(actor, memberId, "Ada Lovelace")).toEqual({ ok: true });

    const rows = await db.select().from(schema.erasureRequests);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.memberId).toBeNull();
    expect(rows[0]!.personLabel).toBe("Ada Lovelace");
    expect(rows[0]!.covers).toBe("Also her husband's record");
  });

  it("a discharged request is not an open one, and is not deleted either", async () => {
    const req = await svc.logErasureRequest(actor, memberId, { receivedAt: new Date(), arrivedVia: "email" });
    expect((await svc.openErasureRequests(actor)).byMember.has(memberId)).toBe(true);

    expect(await svc.dischargeErasureRequest(actor, req.id, "Erased, and the mailing list cleared")).toBe(true);
    expect((await svc.openErasureRequests(actor)).byMember.has(memberId)).toBe(false);

    // Still readable: "received on the 3rd, completed on the 19th" is the answer
    // to a question the Society may be asked years later.
    const all = await svc.erasureRequestsFor(actor, memberId);
    expect(all).toHaveLength(1);
    expect(all[0]!.dischargedAt).not.toBeNull();
    expect(all[0]!.dueAt).toBe(req.dueAt);
  });

  // Erasing the person sets member_id null. A query that drops null-member
  // rows would let carrying out the erasure silently un-count the obligation
  // it was answering, and leave the erasure itself as the only thing that
  // ever cleared the chip.
  describe("a request outliving the person it is about", () => {
    it("stays open and counted after the record is erased", async () => {
      await svc.logErasureRequest(actor, memberId, { receivedAt: new Date(), arrivedVia: "email" });
      const erase = await import("../../src/services/member-erase.js");
      expect(await erase.eraseMember(actor, memberId, "Ada Lovelace")).toEqual({ ok: true });

      const open = await svc.openErasureRequests(actor);
      expect(open.byMember.size, "no record left, so no row to decorate").toBe(0);
      expect(open.unattached, "but the obligation is still outstanding").toHaveLength(1);
      expect(open.unattached[0]!.personLabel).toBe("Ada Lovelace");
      expect(open.openCount, "the chip must still show it").toBe(1);
    });

    it("can be discharged once carried out, which is the only thing that clears it", async () => {
      const req = await svc.logErasureRequest(actor, memberId, { receivedAt: new Date(), arrivedVia: "email" });
      const erase = await import("../../src/services/member-erase.js");
      await erase.eraseMember(actor, memberId, "Ada Lovelace");

      expect(await svc.dischargeErasureRequest(actor, req.id, "Record erased")).toBe(true);
      const open = await svc.openErasureRequests(actor);
      expect(open.openCount).toBe(0);
      expect(open.unattached).toHaveLength(0);

      // Discharging twice is not a second discharge.
      expect(await svc.dischargeErasureRequest(actor, req.id)).toBe(false);
    });
  });

  it("counts REQUESTS, not people — two against one person are two obligations", async () => {
    await svc.logErasureRequest(actor, memberId, { receivedAt: new Date(), arrivedVia: "email" });
    await svc.logErasureRequest(actor, memberId, { receivedAt: new Date(), arrivedVia: "letter" });
    const open = await svc.openErasureRequests(actor);
    expect(open.byMember.size, "a row can only show one").toBe(1);
    expect(open.openCount).toBe(2);
  });

  it("reads as overdue from the first hour past the deadline, not the second day", async () => {
    // Math.ceil of a small negative is -0, which JSON serialises as 0 — so the
    // first 24 hours of overdue displayed as merely "due" (C5).
    // Read two hours past the deadline the service set. Not "a month ago less
    // two hours" by the calendar: on 31 October, a month back rolls over to
    // 1 October, and that request is not due until November.
    const received = new Date(Date.now() - 40 * 86_400_000);
    await svc.logErasureRequest(actor, memberId, { receivedAt: received, arrivedVia: "email" });
    const open = await svc.openErasureRequests(actor, new Date(svc.dueDateFor(received).getTime() + 2 * 3_600_000));
    const view = open.byMember.get(memberId)!;
    expect(view.daysLeft).toBeLessThan(0);
    expect(open.overdueCount).toBe(1);
  });
});
