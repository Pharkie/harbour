import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// SOMEBODY WHO LAPSED AND CAME BACK IS ONE PERSON.
//
// `startMembership` inserts a NEW pending row when a member whose membership
// has lapsed re-joins, and leaves the old lapsed row where it is. The People
// query LEFT JOINs memberships, so without care that person comes back as TWO
// rows — once "Active", once "Former member", the same human contradicting
// themselves in one list — and, because saved-view audiences run over the
// same payload, they match a renewals-chasing "Lapsed" mailing while holding
// a live membership.
//
// Imported data holds one membership row per member, so the first person to
// rejoin after a lapse is the first to have two.

describe.skipIf(!hasDb)("a member who lapsed and re-joined (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/members.js");
  let campaigns: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let actor: { id: string; role: "superadmin" };
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/members.js");
    campaigns = await import("../../src/services/campaigns.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [t] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
    const [staff] = await db.insert(schema.members).values({ email: "office@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };
  });

  /** Lapsed in 2023, re-joined in 2026 — the two rows startMembership leaves. */
  const rejoiner = async () => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: "rejoiner@example.org", firstName: "Nadia", lastName: "Okonjo", marketingOptIn: true })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "lapsed", startedAt: new Date("2019-01-01T00:00:00Z"), currentPeriodEnd: new Date("2023-01-01T00:00:00Z") });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active", startedAt: new Date("2026-01-01T00:00:00Z"), currentPeriodEnd: new Date("2027-01-01T00:00:00Z") });
    return m!.id;
  };

  it("is one row in People, not two", async () => {
    await rejoiner();
    const rows = (await svc.listMembers(actor)).filter((p) => p.email === "rejoiner@example.org");
    expect(rows, "one person is one row, however many memberships they have held").toHaveLength(1);
  });

  it("reads as the member they currently are, not the one they used to be", async () => {
    await rejoiner();
    const [row] = (await svc.listMembers(actor)).filter((p) => p.email === "rejoiner@example.org");
    expect(row?.status).toBe("Active");
    // The live membership's renewal, not the 2023 one's; but Joined is the FIRST
    // join, as the record and the member's own account say it.
    expect(row?.renews).toBe("01 Jan 2027");
    expect(row?.joined).toBe("01 Jan 2019");
  });

  it("is NOT in the renewals-chasing Lapsed audience while their membership is live", async () => {
    await rejoiner();
    // A member who never came back — the audience must still find them, or the
    // test would pass by finding nobody at all.
    const [gone] = await db
      .insert(schema.members)
      .values({ email: "stillgone@example.org", firstName: "Ivo", lastName: "Petrov", marketingOptIn: true })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: gone!.id, tierId, status: "lapsed", startedAt: new Date("2019-01-01T00:00:00Z") });

    await db.insert(schema.savedViews).values({ name: "Lapsed audience", scope: "shared", filter: { categories: ["member"], filing: ["Lapsed"] }, position: 9 });
    const recipients = await campaigns.listAudiences(actor, "newsletter");
    expect(recipients.find((a) => a.name === "Lapsed audience")?.count, "only the one who is actually lapsed").toBe(1);
  });

  it("still reads as a former member when they have not come back", async () => {
    const [m] = await db.insert(schema.members).values({ email: "former@example.org", firstName: "Ada", lastName: "Vance" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "cancelled", startedAt: new Date("2018-01-01T00:00:00Z") });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "lapsed", startedAt: new Date("2021-01-01T00:00:00Z") });

    const rows = (await svc.listMembers(actor)).filter((p) => p.email === "former@example.org");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("Former member");
    // Two dead rows: Joined is the first join, whichever row speaks for them.
    expect(rows[0]?.joined).toBe("01 Jan 2018");
  });
});
