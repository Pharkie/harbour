import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The committee service: public getCommittee() shaping (member-linked vs plain
// name, directory link only when listed in the directory) and the admin CRUD + authz gate.
describe.skipIf(!hasDb)("committee service (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/committee.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };
  const notAllowed = { id: "00000000-0000-0000-0000-0000000000a2", role: "member" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/committee.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  // An appointment belongs to a person record — addAppointment refuses a bare
  // name (docs/people-model.md). These lifecycle tests only need somebody to
  // appoint, so they make one.
  const someone = async (email: string): Promise<string> => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Temp", lastName: "Holder" }).returning({ id: schema.members.id });
    return m!.id;
  };

  // A live membership on a tier that includes a listing: with the opt-in, the
  // member is listed in the directory, so their name links to the profile.
  const giveListing = async (memberId: string, status: "active" | "lapsed" = "active") => {
    const [t] = await db.insert(schema.membershipTiers).values({ slug: `tier-${memberId.slice(0, 8)}`, name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId, tierId: t!.id, status });
  };

  it("groups positions and resolves holders (linked member vs plain name)", async () => {
    const [listed] = await db
      .insert(schema.members)
      .values({ email: "chair@example.com", firstName: "Mary", lastName: "Chair", slug: "mary-chair", directoryOptIn: true, avatarPath: "x/y.jpg", showCommitteePhoto: true })
      .returning();
    await giveListing(listed!.id);
    const [chair] = await db.insert(schema.committeePositions).values({ title: "Chair", grouping: "exec", mailbox: "chair@sea", position: 0 }).returning();
    const [sub] = await db.insert(schema.committeePositions).values({ title: "Journal", grouping: "subcommittee", mailbox: "journal@sea", position: 0 }).returning();
    await db.insert(schema.committeeAppointments).values([
      { positionId: chair!.id, memberId: listed!.id, position: 0 },
      { positionId: sub!.id, displayName: "Plain Name", position: 0 },
    ]);

    const view = await svc.getCommittee();
    expect(view.exec).toHaveLength(1);
    expect(view.subcommittee).toHaveLength(1);

    const chairHolder = view.exec[0]!.holders[0]!;
    expect(chairHolder).toMatchObject({ memberId: listed!.id, name: "Mary Chair", slug: "mary-chair", hasPhoto: true });

    const subHolder = view.subcommittee[0]!.holders[0]!;
    expect(subHolder).toMatchObject({ memberId: null, name: "Plain Name", slug: null, hasPhoto: false });
  });

  it("hides the directory link when the linked member isn't opted in", async () => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: "x@example.com", firstName: "Not", lastName: "Listed", slug: "not-listed", directoryOptIn: false, avatarPath: "a/b.jpg", showCommitteePhoto: true })
      .returning();
    const [pos] = await db.insert(schema.committeePositions).values({ title: "Treasurer", grouping: "exec", position: 0 }).returning();
    await db.insert(schema.committeeAppointments).values({ positionId: pos!.id, memberId: m!.id, position: 0 });

    const holder = (await svc.getCommittee()).exec[0]!.holders[0]!;
    // No public directory link; the headshot shows because they switched it on.
    expect(holder.slug).toBeNull();
    expect(holder.hasPhoto).toBe(true);
  });

  it("hides the directory link when an opted-in member is not listed (lapsed, or no membership)", async () => {
    const [lapsed] = await db.insert(schema.members).values({ email: "lapsed@example.com", firstName: "Lapsed", lastName: "Holder", slug: "lapsed-holder", directoryOptIn: true }).returning();
    await giveListing(lapsed!.id, "lapsed");
    const [none] = await db.insert(schema.members).values({ email: "none@example.com", firstName: "No", lastName: "Membership", slug: "no-membership", directoryOptIn: true }).returning();
    const [pos] = await db.insert(schema.committeePositions).values({ title: "Treasurer", grouping: "exec", position: 0 }).returning();
    await db.insert(schema.committeeAppointments).values([
      { positionId: pos!.id, memberId: lapsed!.id, position: 0 },
      { positionId: pos!.id, memberId: none!.id, position: 1 },
    ]);

    const holders = (await svc.getCommittee()).exec[0]!.holders;
    expect(holders.map((h) => h.slug)).toEqual([null, null]);
  });

  it("supports the admin CRUD lifecycle", async () => {
    const { id: posId } = await svc.createPosition(admin, { title: "Secretary", grouping: "exec", mailbox: "sec@sea" });
    const app = await svc.addAppointment(admin, posId, { memberId: await someone("temp.holder@example.com") });
    expect(app).not.toBeNull();

    await svc.updateAppointment(admin, app!.id, { displayName: "Renamed Holder" });
    await svc.updatePosition(admin, posId, { mailbox: "secretary@sea" });

    let view = await svc.listCommitteeForAdmin(admin);
    const sec = view.find((p) => p.title === "Secretary")!;
    expect(sec.mailbox).toBe("secretary@sea");
    expect(sec.appointments[0]!.displayName).toBe("Renamed Holder");

    await svc.deleteAppointment(admin, app!.id);
    await svc.deletePosition(admin, posId);
    view = await svc.listCommitteeForAdmin(admin);
    expect(view.find((p) => p.title === "Secretary")).toBeUndefined();
  });

  it("applies a display-name override over a linked member's name, and formats the term", async () => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: "anke@example.com", firstName: "Anke", lastName: "van Leeuwen", slug: "anke", directoryOptIn: true })
      .returning();
    await giveListing(m!.id);
    const [pos] = await db.insert(schema.committeePositions).values({ title: "President", grouping: "exec", position: 0 }).returning();
    await db.insert(schema.committeeAppointments).values({
      positionId: pos!.id,
      memberId: m!.id,
      displayName: "Prof Anke van Leeuwen", // honorific the record lacks
      termStart: "2023-01-01",
      termEnd: "2026-01-01",
      position: 0,
    });

    const holder = (await svc.getCommittee()).exec[0]!.holders[0]!;
    expect(holder.name).toBe("Prof Anke van Leeuwen"); // override wins
    expect(holder.memberId).toBe(m!.id); // still linked (photo + directory link)
    expect(holder.slug).toBe("anke");
    expect(holder.term).toBe("2023–2026");
  });

  it("formats one-sided and absent terms", () => {
    expect(svc.formatTerm("2024-06-01", null)).toBe("Since 2024");
    expect(svc.formatTerm(null, "2027-05-31")).toBe("Until 2027");
    expect(svc.formatTerm(null, null)).toBeNull();
  });

  it("round-trips term dates through the admin CRUD and validates the format", async () => {
    const { id: posId } = await svc.createPosition(admin, { title: "Treasurer", grouping: "exec" });
    const app = await svc.addAppointment(admin, posId, { memberId: await someone("pat.holder@example.com"), termStart: "2022-09-01", termEnd: "2025-09-01" });
    let view = await svc.listCommitteeForAdmin(admin);
    let appt = view.find((p) => p.id === posId)!.appointments[0]!;
    expect(appt).toMatchObject({ termStart: "2022-09-01", termEnd: "2025-09-01" });

    await svc.updateAppointment(admin, app!.id, { termEnd: null });
    view = await svc.listCommitteeForAdmin(admin);
    appt = view.find((p) => p.id === posId)!.appointments[0]!;
    expect(appt.termEnd).toBeNull();
    expect(appt.termStart).toBe("2022-09-01");

    await expect(svc.updateAppointment(admin, app!.id, { termStart: "not-a-date" })).rejects.toThrow();
  });

  it("rejects management from an actor without People", async () => {
    await expect(svc.listCommitteeForAdmin(notAllowed)).rejects.toThrow();
    await expect(svc.createPosition(notAllowed, { title: "Nope" })).rejects.toThrow();
  });

  // Committee is a People screen: People at Edit manages it,
  // signed in and by key, and Settings has nothing to do with it.
  it("is People at Edit: the Membership secretary appoints, the Events admin can't, and a key needs People at Edit", async () => {
    const { roleCan, SECTION_COVERS } = await import("../../src/lib/capabilities.js");
    const sec = { id: "00000000-0000-0000-0000-0000000000a3", role: "registration_admin" as const, roles: ["registration_admin"] as const };
    const events = { id: "00000000-0000-0000-0000-0000000000a4", role: "events_admin" as const, roles: ["events_admin"] as const };
    expect(roleCan(sec, "settings", "write")).toBe(false);
    expect(roleCan(sec, "people", "write")).toBe(true);

    await db.insert(schema.members).values({ id: sec.id, email: "registrar@example.org", firstName: "Ruth", lastName: "Elliott" });
    const { id: posId } = await svc.createPosition(sec, { title: "Membership", grouping: "exec" });
    const apptId = (await svc.addAppointment(sec, posId, { memberId: await someone("holder@example.org"), termStart: "2025-01-01" }))!.id;
    await svc.updateAppointment(sec, apptId, { termEnd: "2027-12-31" });
    // Each change is on the Activity log: who appointed whom, to what.
    // Compared as a set: a select with no ORDER BY returns rows in any order.
    const audited = await db.select().from(schema.auditLog);
    expect(audited.map((r) => [r.action, r.actorId]).sort()).toEqual(
      [
        ["committee.post_added", sec.id],
        ["committee.appointed", sec.id],
        ["committee.appointment_changed", sec.id],
      ].sort(),
    );
    expect(audited.find((r) => r.action === "committee.appointed")!.subjectLabel).toBe("Membership");
    expect((await svc.listCommitteeForAdmin(sec)).find((p) => p.id === posId)!.appointments).toHaveLength(1);

    await expect(svc.createPosition(events, { title: "Nope" })).rejects.toThrow();
    await expect(svc.deleteAppointment(events, apptId)).rejects.toThrow();

    // Through a key: People at Edit (every permission of People's write cover)
    // does it; the same key without one of them does not.
    const peopleEdit: Record<string, string> = { ...SECTION_COVERS.people.write };
    const viaKey = (grants: Record<string, string>) => ({ ...sec, viaKey: { id: "k", name: "Claude", grants: grants as never } });
    await svc.updatePosition(viaKey(peopleEdit), posId, { title: "Membership officer" });
    const short = { ...peopleEdit, "person.notes": "read" };
    await expect(svc.updatePosition(viaKey(short), posId, { title: "Nope" })).rejects.toThrow();
    expect(await svc.deleteAppointment(viaKey(peopleEdit), apptId)).toBe(true);
  });

  // The screen's holder picker is the people lookup (PersonPicker), then this
  // service's write. The People list leaves out a staff login with no
  // membership, so a picker reading it could not appoint her at all.
  it("appoints a holder the people lookup finds", async () => {
    const lookup = await import("../../src/services/people-lookup.js");
    const { STAFF_ROLES, can, roleCan } = await import("../../src/lib/capabilities.js");
    await db.insert(schema.members).values({ email: "conference-organiser@example.org", fullName: "Connie Farrow", firstName: "Connie", lastName: "Farrow" });
    const { id: posId } = await svc.createPosition(admin, { title: "Conference lead", grouping: "subcommittee" });

    const found = await lookup.lookupPeople(admin, "farrow");
    expect(found.people.map((p) => p.name)).toEqual(["Connie Farrow"]);
    const connie = found.people[0]!.id;
    await svc.addAppointment(admin, posId, { memberId: connie });
    const held = (await svc.listCommitteeForAdmin(admin)).find((p) => p.id === posId)!.appointments;
    expect(held.map((a) => [a.memberId, a.memberName, a.memberEmail])).toEqual([[connie, "Connie Farrow", "conference-organiser@example.org"]]);

    // Whoever may write the committee may search for its holders, so the
    // picker is never offered to a role the lookup refuses.
    const writers = STAFF_ROLES.filter((r) => roleCan(r, "people", "write"));
    expect(writers.length).toBeGreaterThan(0);
    for (const role of writers) expect(can(role, "person.basic", "read"), role).toBe(true);
  });
});
