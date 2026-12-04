import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// One person's export where the UKCP module is off (docs/open-source-split.md,
// phase 4b): there is no UKCP file to leave out, so the copy says nothing about
// one, carries no UKCP register, and counts as whole in Activity.
vi.mock("../../src/site/config.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/site/config.js")>();
  const { modules: _modules, ...rest } = real.siteConfig;
  return { siteConfig: rest };
});

describe.skipIf(!hasDb)("member record export, UKCP module off (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/member-export.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let actor: { id: string; role: "superadmin"; roles: ["superadmin"] };
  let memberId: string;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/member-export.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db.insert(schema.members).values({ email: "office@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin", roles: ["superadmin"] };
    const [m] = await db
      .insert(schema.members)
      .values({ email: "ada@example.org", firstName: "Ada", lastName: "Lovelace", ukcpRegistered: true, ukcpFirstRegistered: "2015-06-01" })
      .returning({ id: schema.members.id });
    memberId = m!.id;
  });

  it("leaves the UKCP parts out silently and counts the copy whole", async () => {
    const file = await svc.exportMemberRecord(actor, memberId, new Date("2026-11-16T10:00:00Z"));
    const data = JSON.parse(file!.json) as Record<string, unknown>;
    expect(data).not.toHaveProperty("notIncluded");
    expect(data).not.toHaveProperty("accreditationRenewals");
    expect(data).not.toHaveProperty("supervisionConfirmationsGiven");
    const person = data.person as Record<string, unknown>;
    expect(person.lastName).toBe("Lovelace");
    for (const key of ["ukcpRegistered", "ukcpFirstRegistered", "ukcpRound"]) expect(person, key).not.toHaveProperty(key);

    const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "export.people"));
    expect(rows[0]!.detail).toMatchObject({ wholeRecord: true, ukcpFile: false });
  });
});
