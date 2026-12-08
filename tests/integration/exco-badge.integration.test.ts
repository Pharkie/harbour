import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Committee posts: ExCo membership (the free event place) is derived from the
// committee record, exec group only, and never expires on its own. Every post
// held, exec or subcommittee, is listed for the member record's badges. Each is
// a decision rather than an accident, so each is pinned here: reading
// `term_end` or widening the free place to subcommittees fails this file first.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("ExCo badge (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let committee: typeof import("../../src/services/committee.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    committee = await import("../../src/services/committee.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const person = async (first: string) => {
    const [m] = await db
      .insert(schema.members)
      .values({ firstName: first, lastName: "Test", email: `${first.toLowerCase()}@example.org` })
      .returning({ id: schema.members.id });
    return m!.id;
  };
  const appoint = async (
    title: string,
    grouping: "exec" | "subcommittee",
    opts: { memberId?: string; displayName?: string; active?: boolean; termEnd?: string } = {},
  ) => {
    const [pos] = await db
      .insert(schema.committeePositions)
      .values({ title, grouping, active: opts.active ?? true })
      .returning({ id: schema.committeePositions.id });
    await db.insert(schema.committeeAppointments).values({
      positionId: pos!.id,
      memberId: opts.memberId ?? null,
      displayName: opts.displayName ?? null,
      termEnd: opts.termEnd ?? null,
    });
  };

  it("an exec appointment is ExCo; a subcommittee one is not", async () => {
    const treasurer = await person("Treasurer");
    const bursaries = await person("Bursaries");
    await appoint("Treasurer", "exec", { memberId: treasurer });
    await appoint("Bursaries", "subcommittee", { memberId: bursaries });

    expect(await committee.isOnExco(treasurer)).toBe(true);
    // The decision: ExCo only. Subcommittee and volunteer roles are not ExCo,
    // which is also what WordPress grants today.
    expect(await committee.isOnExco(bursaries)).toBe(false);
  });

  it("a member with no appointment at all has no badge", async () => {
    expect(await committee.isOnExco(await person("Nobody"))).toBe(false);
  });

  it("a term that ended in the past still carries the badge", async () => {
    const chair = await person("Chair");
    await appoint("Chair", "exec", { memberId: chair, termEnd: "2020-01-01" });
    // Deliberate: nothing reads term dates. The badge goes when somebody removes
    // the appointment, and not before — a badge expiring off data nobody
    // maintains would revoke the wrong person in silence.
    expect(await committee.isOnExco(chair)).toBe(true);
  });

  it("retiring the position removes the badge", async () => {
    const old = await person("Retired");
    await appoint("Historian", "exec", { memberId: old, active: false });
    expect(await committee.isOnExco(old)).toBe(false);
  });

  it("hasCommitteeAppointment is the wider question — it counts subcommittees too", async () => {
    const journal = await person("Journal");
    await appoint("Journal", "subcommittee", { memberId: journal });
    expect(await committee.hasCommitteeAppointment(journal)).toBe(true);
    expect(await committee.isOnExco(journal)).toBe(false);
  });

  it("the member record lists BOTH groups, so a subcommittee holder gets a badge", async () => {
    const journal = await person("Journal");
    await appoint("Journal", "subcommittee", { memberId: journal });
    expect(await committee.committeePositionsFor(journal)).toEqual([{ title: "Journal", grouping: "subcommittee" }]);
    expect(await committee.isOnExco(journal)).toBe(false);
  });

  it("someone holding positions in both groups gets both, exec first", async () => {
    const both = await person("Both");
    await appoint("Treasurer", "exec", { memberId: both });
    await appoint("Bursaries", "subcommittee", { memberId: both });
    // One entry per post, each with its own grouping: the record draws one badge each.
    expect(await committee.committeePositionsFor(both)).toEqual([
      { title: "Treasurer", grouping: "exec" },
      { title: "Bursaries", grouping: "subcommittee" },
    ]);
    expect(await committee.isOnExco(both)).toBe(true);
  });

  it("a retired position drops off the record's list as well as the badge", async () => {
    const old = await person("Old");
    await appoint("Historian", "exec", { memberId: old, active: false });
    expect(await committee.committeePositionsFor(old)).toEqual([]);
  });

  it("an appointment must belong to a person — a bare name is refused", async () => {
    const [pos] = await db.insert(schema.committeePositions).values({ title: "Chair", grouping: "exec" }).returning({ id: schema.committeePositions.id });
    const admin = { id: "00000000-0000-0000-0000-000000000001", role: "superadmin" as const };
    // docs/people-model.md: Harbour tracks people. A holder with a name and no
    // record is someone the rest of the system cannot see, so the service
    // refuses it whatever the UI offers.
    await expect(committee.addAppointment(admin, pos!.id, { displayName: "A Name With No Record" })).rejects.toThrow();
  });

  it("an existing appointment cannot be unlinked back into a bare name", async () => {
    const who = await person("Linked");
    const [pos] = await db.insert(schema.committeePositions).values({ title: "Treasurer", grouping: "exec" }).returning({ id: schema.committeePositions.id });
    const admin = { id: "00000000-0000-0000-0000-000000000001", role: "superadmin" as const };
    const appt = await committee.addAppointment(admin, pos!.id, { memberId: who });
    await expect(committee.updateAppointment(admin, appt!.id, { memberId: null })).rejects.toThrow();
    expect(await committee.isOnExco(who)).toBe(true);
  });
});
