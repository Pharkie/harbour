import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { parseCsv, unzipToText } from "./zip-read.js";

const hasDb = await testDbAvailable();

// One vocabulary per fact, and the same one in every export: the People CSV's
// Status and Tier, and members.csv's Membership status and Membership level,
// read alike for one person. How a membership ended (lapsed or cancelled) is a
// second fact with its own Ended column. The files are compared against each
// other, because asserting each on its own lets them drift together.
describe.skipIf(!hasDb)("the People CSV and members.csv speak one vocabulary (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let exports_: typeof import("../../src/services/exports.js");
  let portable: typeof import("../../src/services/portable-export.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    exports_ = await import("../../src/services/exports.js");
    portable = await import("../../src/services/portable-export.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
  });

  /** The subject's row as {header: cell}, from either file. */
  const cells = (csv: string): Record<string, string> => {
    const rows = parseCsv(csv);
    const header = rows[0]!;
    const row = rows.find((r) => r.includes("subject@example.com"))!;
    return Object.fromEntries(header.map((h, i) => [h, row[i] ?? ""]));
  };

  /** One member on a tier with a membership in `status`, returned with both
   *  exports' cells for them. */
  async function allExports(status: "active" | "lapsed" | "cancelled" | "pending") {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "intl-member", name: "International", pricePennies: 7000 }).returning();
    const [m] = await db.insert(schema.members).values({ email: "subject@example.com", firstName: "Sub", lastName: "Ject", accreditation: "UKCP" }).returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status });

    const people = await exports_.exportPeople(admin, [m!.id]);
    const archive = await portable.exportPortableDatabase(admin, {}, new Date("2026-08-31T10:00:00Z"));

    return {
      people: cells(people.csv),
      // Its headers differ (this file is written for a stranger loading it into
      // another platform, so "Membership level" rather than "Tier"), which is
      // fine: the rule is one VOCABULARY per fact, not one header per fact.
      portable: cells(unzipToText(archive.bytes)["members.csv"]!),
    };
  }

  for (const status of ["active", "lapsed", "cancelled", "pending"] as const) {
    it(`a ${status} membership reads the same in both files`, async () => {
      const { people, portable: port } = await allExports(status);
      expect(port["Membership status"], `the portable export must not be a second vocabulary (${status})`).toBe(people.Status);
      expect(port["Membership level"], `Tier must not be a second vocabulary (${status})`).toBe(people.Tier);
    });
  }

  it("uses the human label for Tier, not the internal code or slug", async () => {
    const { people, portable: port } = await allExports("active");
    // "INTL" is the code and "intl-member" the slug; neither belongs in a file
    // somebody opens in Excel.
    expect(people.Tier).toBe("International");
    expect(port["Membership level"]).toBe("International");
  });

  it("keeps HOW a membership ended, in its own column rather than Status's", async () => {
    // Lapsed (expired unrenewed, lapse-memberships.ts) vs cancelled (actively
    // cancelled, stripe.ts). Losing it in the PORTABLE export would lose it in
    // the one file whose purpose is to lose nothing.
    const lapsed = await allExports("lapsed");
    expect(lapsed.people.Status).toBe("Former member");
    expect(lapsed.portable["Membership status"]).toBe("Former member");
    expect(lapsed.portable.Ended).toBe("Lapsed");

    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
    const cancelled = await allExports("cancelled");
    expect(cancelled.people.Status, "same Status as a lapsed member — that is the point").toBe("Former member");
    expect(cancelled.portable["Membership status"]).toBe("Former member");
    expect(cancelled.portable.Ended, "the archive keeps the distinction too").toBe("Cancelled");
  });

  it("leaves Ended empty for a member who has not ended", async () => {
    const { people, portable: port } = await allExports("active");
    expect(people.Status).toBe("Active");
    expect(port["Membership status"]).toBe("Active");
    expect(port.Ended).toBe("");
  });

  it("🛑 never MOVES a column of members.csv — a new one is appended, and Ended proves it", async () => {
    // membermojo binds by column POSITION, not header name. Inserting a new
    // column beside "Membership status" — where "Ended" belongs conceptually —
    // would shift every column after it and corrupt an import silently. So new
    // columns go on the end and the ones already there never move. One side of
    // this assertion is the real file.
    const archive = await portable.exportPortableDatabase(admin, {}, new Date("2026-08-31T10:00:00Z"));
    const header = parseCsv(unzipToText(archive.bytes)["members.csv"]!)[0]!;
    expect(header.indexOf("Membership status")).toBe(13);
    // Ended was the first column appended; its index is what must not move.
    expect(header.indexOf("Ended")).toBe(41);
  });
});
