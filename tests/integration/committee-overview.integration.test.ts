import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The Committee overview (docs/roles.md): totals and trends, small counts
// withheld, no person in the answer, refused to anyone but its two holders.
describe.skipIf(!hasDb)("committee overview (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let overview: typeof import("../../src/services/committee-overview.js");

  const now = new Date("2026-07-26T12:00:00Z");
  const holder = { id: "00000000-0000-0000-0000-0000000000c1", role: "committee_overview" as const };
  const superadmin = { id: "00000000-0000-0000-0000-0000000000c2", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    overview = await import("../../src/services/committee-overview.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const give = async (n: number, month: string, amount = 2500) => {
    for (let i = 0; i < n; i++)
      await db.insert(schema.contributions).values({ type: "donation", amountPennies: amount, status: "succeeded", createdAt: new Date(`${month}-10T12:00:00Z`) });
  };

  it("withholds a month of one to four donations, and shows five", async () => {
    await give(3, "2026-05");
    await give(5, "2026-06");
    const o = await overview.committeeOverview(holder, now);
    const may = o.income.find((m) => m.month === "2026-05")!;
    const june = o.income.find((m) => m.month === "2026-06")!;
    const april = o.income.find((m) => m.month === "2026-04")!;
    expect(may.donation).toBeNull();
    expect(june.donation).toBe(5 * 2500);
    // Nothing paid is nothing, not a withheld figure.
    expect(april.donation).toBe(0);
  });

  it("withholds a month's joins and lapses of fewer than five", async () => {
    const people = await db
      .insert(schema.members)
      .values(Array.from({ length: 8 }, (_, i) => ({ email: `p${i}@example.org`, firstName: `P${i}`, lastName: "Test" })))
      .returning({ id: schema.members.id });
    // Two join in May and one of them lapses in June; six join in June.
    await db.insert(schema.membershipPeriods).values([
      { memberId: people[0]!.id, startedAt: new Date("2026-05-03T10:00:00Z"), endedAt: new Date("2026-06-04T10:00:00Z"), source: "harbour" },
      { memberId: people[1]!.id, startedAt: new Date("2026-05-09T10:00:00Z"), source: "harbour" },
      ...people.slice(2).map((p) => ({ memberId: p.id, startedAt: new Date("2026-06-12T10:00:00Z"), source: "harbour" as const })),
    ]);
    const o = await overview.committeeOverview(superadmin, now);
    const may = o.movement.find((m) => m.month === "2026-05")!;
    const june = o.movement.find((m) => m.month === "2026-06")!;
    expect(may.joined).toBeNull();
    expect(june.joined).toBe(6);
    expect(june.lapsed).toBeNull();
  });

  it("withholds an event's income by its payments, not its places", async () => {
    const [ev] = await db.insert(schema.events).values({ title: "Loss", slug: "loss-overview", startsAt: new Date("2026-07-20T18:00:00Z"), published: true }).returning({ id: schema.events.id });
    // Six comped places and one paid: seven places, one payment.
    const [pay] = await db.insert(schema.contributions).values({ type: "event_ticket", amountPennies: 4500, status: "succeeded", createdAt: new Date("2026-07-01T12:00:00Z") }).returning({ id: schema.contributions.id });
    await db.insert(schema.eventTickets).values([
      { eventId: ev!.id, contributionId: pay!.id },
      ...Array.from({ length: 6 }, () => ({ eventId: ev!.id })),
    ]);
    const o = await overview.committeeOverview(holder, now);
    const row = o.events.find((e) => e.title === "Loss")!;
    expect(row.places).toBe(7);
    expect(row.income).toBeNull();
  });

  it("carries no person: no name, email or id of anybody in the answer", async () => {
    const [p] = await db.insert(schema.members).values({ email: "rhea.adebanjo@example.org", firstName: "Rhea", lastName: "Adebanjo" }).returning({ id: schema.members.id });
    await db.insert(schema.contributions).values({ type: "donation", memberId: p!.id, amountPennies: 5000, status: "succeeded", createdAt: new Date("2026-06-10T12:00:00Z") });
    await db.insert(schema.membershipPeriods).values({ memberId: p!.id, startedAt: new Date("2026-06-01T10:00:00Z"), source: "harbour" });
    const json = JSON.stringify(await overview.committeeOverview(holder, now));
    for (const needle of ["Rhea", "Adebanjo", "rhea.adebanjo", p!.id]) expect(json).not.toContain(needle);
  });

  it("opens for its holder and the superadmin and for nobody else", async () => {
    await expect(overview.committeeOverview(holder, now)).resolves.toBeDefined();
    await expect(overview.committeeOverview(superadmin, now)).resolves.toBeDefined();
    for (const role of ["registration_admin", "treasurer", "events_admin", "emails_admin", "journal_admin", "circular_editor", "website_editor"] as const)
      await expect(overview.committeeOverview({ id: "00000000-0000-0000-0000-0000000000c3", role }, now), role).rejects.toMatchObject({ code: "forbidden" });
    await expect(overview.committeeOverview(null, now)).rejects.toMatchObject({ code: "forbidden" });
  });
});
