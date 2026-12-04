import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// bulkUpdateArticles: apply one field-change (issue / access / section /
// published date) to many articles at once. Needs a real Postgres.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("bulkUpdateArticles (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const admin = { id: "00000000-0000-0000-0000-000000000001", role: "superadmin" as const };
  const mk = async (slug: string) =>
    (await db.insert(schema.journalArticles).values({ title: `T ${slug}`, slug, access: "paywall" }).returning({ id: schema.journalArticles.id }))[0]!.id;

  it("assigns an issue + sets access across many, returning the count", async () => {
    const [iss] = await db.insert(schema.journalIssues).values({ volume: 37, number: 1, slug: "37-1", title: "Vol 37(1)" }).returning({ id: schema.journalIssues.id });
    const a = await mk("a");
    const b = await mk("b");

    const n = await svc.bulkUpdateArticles(admin, [a, b, "not-a-uuid"], { issueId: iss!.id, access: "open" });
    expect(n).toBe(2);
    const rows = await db.select({ access: schema.journalArticles.access, issueId: schema.journalArticles.issueId }).from(schema.journalArticles).where(inArray(schema.journalArticles.id, [a, b]));
    expect(rows.every((r) => r.access === "open" && r.issueId === iss!.id)).toBe(true);
  });

  it("no-ops on an empty patch and rejects a non-journal role", async () => {
    const a = await mk("safe");
    expect(await svc.bulkUpdateArticles(admin, [a], {})).toBe(0);
    await expect(svc.bulkUpdateArticles({ id: "x", role: "events_admin" }, [a], { access: "open" })).rejects.toThrow();
  });
});
