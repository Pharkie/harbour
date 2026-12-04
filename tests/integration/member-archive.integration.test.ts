import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Archiving and reinstating a member record.
//
// THE TEST THAT MATTERS IS THE CONSENT ONE. Design named this as the thing most
// likely to be built wrong, and asked for a test proving it isn't: the tempting
// implementation snapshots the directory and mailing flags on archive and puts
// them back on reinstate, which silently re-lists somebody in the public
// directory and re-subscribes them to mail they never re-consented to.
//
// It would also look correct in every screenshot.

describe.skipIf(!hasDb)("archiving a member (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/member-archive.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let actor: { id: string; role: "superadmin" };
  let memberId: string;

  const read = async () => {
    const [m] = await db
      .select({
        filingState: schema.members.filingState,
        directoryOptIn: schema.members.directoryOptIn,
        marketingOptIn: schema.members.marketingOptIn,
        archivedAt: schema.members.archivedAt,
        archivedReason: schema.members.archivedReason,
        archivedBy: schema.members.archivedBy,
      })
      .from(schema.members)
      .where(eq(schema.members.id, memberId));
    return m!;
  };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/member-archive.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db
      .insert(schema.members)
      .values({ email: "office@example.org", firstName: "O", lastName: "Ffice" })
      .returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };
    // A LISTED member who receives mail — the state that has something to lose.
    const [m] = await db
      .insert(schema.members)
      .values({ email: "member@example.org", firstName: "A", lastName: "Member", directoryOptIn: true, marketingOptIn: true })
      .returning({ id: schema.members.id });
    memberId = m!.id;
  });

  it("takes the record out of the directory and out of every mailing", async () => {
    expect(await svc.archiveMember(actor, memberId, { reason: "Lapsed 24 months" })).toEqual({ ok: true });
    const m = await read();
    expect(m.filingState).toBe("archived");
    expect(m.directoryOptIn).toBe(false);
    expect(m.marketingOptIn).toBe(false);
    expect(m.archivedAt).toBeInstanceOf(Date);
    expect(m.archivedReason).toBe("Lapsed 24 months");
  });

  it("🛑 REINSTATE DOES NOT RESTORE THE DIRECTORY LISTING OR THE MAILINGS", async () => {
    // The whole point. Both flags were CONSENT, and consent does not resume
    // because a filing state changed — somebody archived in 2024 and reinstated
    // in 2027 has not agreed to anything in between.
    await withMembership("lapsed");
    await svc.archiveMember(actor, memberId, { reason: "Lapsed 24 months" });
    expect(await svc.reinstateMember(actor, memberId)).toEqual({ ok: true });

    const m = await read();
    expect(m.filingState, "the record comes back").toBe("member");
    expect(m.archivedAt, "and stops looking archived").toBeNull();
    expect(m.archivedReason).toBeNull();

    expect(m.directoryOptIn, "must NOT be re-listed publicly").toBe(false);
    expect(m.marketingOptIn, "must NOT be re-subscribed to mail").toBe(false);
  });

  it("records who archived it, and null when the job did", async () => {
    await svc.archiveMember(actor, memberId, { reason: "Archived by staff" });
    expect((await read()).archivedBy).toBe(actor.id);

    await svc.reinstateMember(actor, memberId);
    // `by: null` is how the automatic job identifies itself. A record should say
    // whether a human was involved.
    await svc.archiveMember(actor, memberId, { reason: "Lapsed 24 months", by: null });
    expect((await read()).archivedBy).toBeNull();
  });

  it("blocks sign-in while archived, and allows it again once reinstated", async () => {
    // Derived from the filing state, not stored — which is what lets reinstate
    // restore ACCESS without restoring CONSENT.
    expect(svc.canSignIn({ filingState: "member" })).toBe(true);
    expect(svc.canSignIn({ filingState: "archived" })).toBe(false);
    expect(svc.canSignIn({ filingState: "contact" })).toBe(true);
  });

  // 🛑 "Active · Archived" IS NOT A STATE. Archiving means the membership is
  // over — out of the directory, out of every mailing, no sign-in — so doing it
  // to a live membership both describes a person nonsensically and revokes
  // access they have paid for. The auto-archive job always held this rule (it
  // only considers lapsed and cancelled) and the Society's retention policy
  // states it; the staff button was the one path that didn't check, which is
  // how the invariant came to live in the job instead of in the data.
  const withMembership = async (status: "active" | "pending" | "lapsed" | "cancelled") => {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: `t-${status}`, name: status, pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId, tierId: tier!.id, status });
  };

  it("archiving a staff record removes its roles, so neither Reinstate nor a rejoin brings staff access back", async () => {
    // Archive of a staff record is superadmin-only, but both ways back are not:
    // Reinstate is People-write and a rejoin needs only a payment. With the
    // roles kept, either would hand the access back with no superadmin.
    await withMembership("lapsed");
    await db.insert(schema.memberRoles).values([{ memberId, role: "treasurer" }, { memberId, role: "events_admin" }]);
    expect(await svc.archiveMember(actor, memberId, { reason: "Left the committee" })).toEqual({ ok: true });

    const roles = () => db.select({ role: schema.memberRoles.role }).from(schema.memberRoles).where(eq(schema.memberRoles.memberId, memberId));
    expect(await roles()).toEqual([]);
    const [line] = await db.select({ actorId: schema.auditLog.actorId, detail: schema.auditLog.detail }).from(schema.auditLog).where(eq(schema.auditLog.action, "member.role_changed"));
    expect(line).toMatchObject({ actorId: actor.id, detail: { to: "member" } });
    expect(((line!.detail as { from: string[] }).from).sort()).toEqual(["events_admin", "treasurer"]);

    const secretary = { id: actor.id, role: "registration_admin" as const };
    expect(await svc.reinstateMember(secretary, memberId)).toEqual({ ok: true });
    expect(await roles()).toEqual([]);

    await svc.archiveMember(actor, memberId, { reason: "Lapsed again" });
    expect(await svc.reinstateMemberForRejoin(memberId)).toEqual({ ok: true });
    expect(await roles()).toEqual([]);
  });

  it("reinstates a contact as a contact: no membership row, so not counted as a member", async () => {
    // A booking contact whose erasure request was logged, then withdrawn. Filed
    // `member` again, they would count as a member and never be auto-archived.
    await db.update(schema.members).set({ filingState: "contact" }).where(eq(schema.members.id, memberId));
    await svc.archiveMember(actor, memberId, { reason: "Erasure request logged" });
    expect((await read()).filingState).toBe("archived");
    expect(await svc.reinstateMember(actor, memberId)).toEqual({ ok: true });
    expect((await read()).filingState).toBe("contact");
  });

  it("reinstates anybody holding a membership row as a member, a contact included", async () => {
    await db.update(schema.members).set({ filingState: "contact" }).where(eq(schema.members.id, memberId));
    await withMembership("lapsed");
    await svc.archiveMember(actor, memberId, { reason: "Archived by staff" });
    await svc.reinstateMember(actor, memberId);
    expect((await read()).filingState).toBe("member");
  });

  it("REFUSES to file away somebody whose membership is still live", async () => {
    await withMembership("active");
    expect(await svc.archiveMember(actor, memberId, { reason: "Archived by staff" })).toEqual({ ok: false, reason: "still_a_member" });
    const m = await read();
    expect(m.filingState, "the record must be untouched").not.toBe("archived");
    // And the consent flags are not a consolation prize for a refused archive.
    expect(m.directoryOptIn).toBe(true);
    expect(m.marketingOptIn).toBe(true);
  });

  it("refuses somebody who cancelled but has paid to the end of the year", async () => {
    // Turning off auto-renewal writes `cancelled` IMMEDIATELY with cancel_at =
    // the end of the period already paid for. Cancel in month two of twelve and
    // you read as cancelled while still being a member for ten more months —
    // your own account page says "ends on <date>". Archiving there disables a
    // sign-in that has been paid for, which is the same harm as archiving an
    // active member by another route.
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "t-cancel-future", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const endsNextYear = new Date(Date.now() + 300 * 24 * 3600 * 1000);
    await db.insert(schema.memberships).values({ memberId, tierId: tier!.id, status: "cancelled", cancelAt: endsNextYear, currentPeriodEnd: endsNextYear });

    expect(await svc.archiveMember(actor, memberId, { reason: "Archived by staff" })).toEqual({ ok: false, reason: "still_a_member" });
  });
});
