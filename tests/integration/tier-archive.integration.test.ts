import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Archiving a membership tier: only an empty one, and it can be brought back.
describe.skipIf(!hasDb)("archiving a membership tier (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let archive: typeof import("../../src/services/tier-archive.js");

  const NOW = new Date("2026-09-04T12:00:00Z");
  const superadmin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };
  const registrar = { id: "00000000-0000-0000-0000-0000000000a2", role: "registration_admin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    archive = await import("../../src/services/tier-archive.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: superadmin.id, email: "super@example.com", firstName: "Su", lastName: "Per" },
      { id: registrar.id, email: "reg@example.com", firstName: "Reg", lastName: "Istrar" },
    ]);
  });

  const seedTiers = async () => {
    const [student, uk] = await db
      .insert(schema.membershipTiers)
      .values([
        { slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", featuredOnMembershipPage: true, sortOrder: 1 },
        { slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", sortOrder: 2 },
      ])
      .returning();
    return { student: student!, uk: uk! };
  };

  const addMember = async (tierId: string, status: "active" | "lapsed", currentPeriodEnd: Date) => {
    const [m] = await db.insert(schema.members).values({ email: `m-${status}-${tierId.slice(0, 4)}@example.com`, firstName: "Mem", lastName: "Ber" }).returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status, currentPeriodEnd });
  };

  it("refuses a tier somebody is on, naming the count", async () => {
    const { student } = await seedTiers();
    await addMember(student.id, "active", new Date("2027-03-01T00:00:00Z"));

    expect((await archive.planTierArchive(superadmin, student.id, { now: NOW })).blocked).toBe("Student member has 1 member. Move them to another tier first.");
    await expect(archive.archiveTier(superadmin, student.id, { now: NOW })).rejects.toThrow("Move them to another tier first.");
    const [row] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.id, student.id));
    expect(row!.archivedAt).toBeNull();
  });

  it("archives an empty tier off sale and off the Membership page, leaves lapsed members on it, and brings it back", async () => {
    const { student } = await seedTiers();
    await addMember(student.id, "lapsed", new Date("2025-03-01T00:00:00Z"));

    expect((await archive.planTierArchive(superadmin, student.id, { now: NOW })).blocked).toBeNull();
    await archive.archiveTier(superadmin, student.id, { now: NOW });
    const [archived] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.id, student.id));
    expect(archived).toMatchObject({ archivedAt: NOW, publicJoinable: false, featuredOnMembershipPage: false });
    const [lapsed] = await db.select().from(schema.memberships);
    expect(lapsed!.tierId).toBe(student.id);

    await archive.restoreTier(superadmin, student.id);
    const [back] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.id, student.id));
    expect(back).toMatchObject({ archivedAt: null, publicJoinable: false, featuredOnMembershipPage: false });
    await expect(archive.restoreTier(superadmin, student.id)).rejects.toThrow("Student member is not archived.");
  });
});
