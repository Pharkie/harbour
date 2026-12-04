import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// listSubmissionsForMember aggregates CPD hours per registration year for the
// admin member-record history. Needs a real Postgres (multi-row aggregation +
// the evidence-key join); skipped when no test DB is reachable.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("listSubmissionsForMember (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let listSubmissionsForMember: typeof import("../../src/services/accreditation.js")["listSubmissionsForMember"];
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-0000000000aa", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    ({ listSubmissionsForMember } = await import("../../src/services/accreditation.js"));
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  it("returns one row per year, newest first, with aggregated + evidenced hours", async () => {
    const [m] = await db.insert(schema.members).values({ email: "h@example.com", firstName: "His", lastName: "Story" }).returning();
    const memberId = m!.id;
    // 2024: 20h (10h evidenced). 2025: 30h, none evidenced.
    const [s24] = await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId, year: 2024, status: "approved", feePaid: true }).returning();
    const [s25] = await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId, year: 2025, status: "draft", feePaid: false }).returning();
    await db.insert(schema.cpdEntries).values([
      { submissionId: s24!.id, activityType: 1, hours: 10, evidenceKey: "k1" },
      { submissionId: s24!.id, activityType: 2, hours: 10 },
      { submissionId: s25!.id, activityType: 1, hours: 30 },
    ]);

    const rows = await listSubmissionsForMember(admin, memberId);
    expect(rows.map((r) => r.year)).toEqual([2025, 2024]); // newest first
    const y24 = rows.find((r) => r.year === 2024)!;
    expect(y24.cpdHours).toBe(20);
    expect(y24.evidencedHours).toBe(10);
    expect(y24.meetsAnnual).toBe(false); // 20 < 25
    expect(y24.feePaid).toBe(true);
    const y25 = rows.find((r) => r.year === 2025)!;
    expect(y25.cpdHours).toBe(30);
    expect(y25.meetsAnnual).toBe(true); // 30 >= 25
    expect(y25.evidencedHours).toBe(0);
  });

  it("returns [] for a member with no submissions", async () => {
    const [m] = await db.insert(schema.members).values({ email: "none@example.com", firstName: "No", lastName: "Sub" }).returning();
    expect(await listSubmissionsForMember(admin, m!.id)).toEqual([]);
  });
});
