import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The Crossref bulk URL update rows (docs/journal-export.md).
//
// WHAT THIS GUARDS: a DOI missing from the file is a DOI left pointing at a dead
// host, permanently — Crossref lets a former member's DOIs keep resolving to
// their last-registered URL but never lets them be updated again. So the export
// must either carry a DOI or SAY it didn't, and "say" has to be countable.
//
// 🛑 A NULL doi_status is the case to watch: an `inArray(doiStatus, [...])`
// filter drops NULLs silently, and nothing in the summary would mention them.
describe.skipIf(!hasDb)("Crossref URL export (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal-export.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000e2", role: "superadmin" as const };
  const BASE = "https://archive.example.org";
  const countOf = (skipped: { status: string; count: number }[], status: string): number =>
    skipped.find((s) => s.status === status)?.count ?? 0;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal-export.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "a@example.com", firstName: "Ad", lastName: "Min" });
    const [iss] = await db
      .insert(schema.journalIssues)
      .values({ slug: "vol-37-no-2", volume: 37, number: 2, doi: "10.5555/ea.37.2", doiStatus: "registered" })
      .returning({ id: schema.journalIssues.id });
    await db.insert(schema.journalArticles).values([
      { title: "Registered", slug: "reg", doi: "10.5555/ea.37.2.001", doiStatus: "registered", issueId: iss!.id },
      { title: "Stale", slug: "stale", doi: "10.5555/ea.37.2.002", doiStatus: "stale", issueId: iss!.id },
      { title: "Submitted", slug: "sub", doi: "10.5555/ea.37.2.003", doiStatus: "submitted", issueId: iss!.id },
      { title: "Assigned", slug: "assigned", doi: "10.5555/ea.37.2.004", doiStatus: "assigned", issueId: iss!.id },
      { title: "Errored", slug: "err", doi: "10.5555/ea.37.2.005", doiStatus: "error", issueId: iss!.id },
      { title: "Null status", slug: "nullstatus", doi: "10.5555/ea.37.2.006", doiStatus: null, issueId: iss!.id },
      { title: "No DOI at all", slug: "nodoi", doi: null, doiStatus: null, issueId: iss!.id },
    ]);
  });

  it("carries every DOI Crossref knows about, and no others, at its landing page", async () => {
    const { articles, issues } = await svc.crossrefUrlRows(admin, BASE);
    expect(articles.map((a) => a.doi).sort()).toEqual([
      "10.5555/ea.37.2.001",
      "10.5555/ea.37.2.002",
      "10.5555/ea.37.2.003",
    ]);
    expect(issues.map((i) => i.doi)).toEqual(["10.5555/ea.37.2"]);
    expect(articles.find((a) => a.doi === "10.5555/ea.37.2.001")?.url).toBe(`${BASE}/journal/reg`);
    expect(issues[0]?.url).toBe(`${BASE}/journal/issues/vol-37-no-2`);
  });

  it("🛑 counts every DOI it leaves out, a NULL status included, by status", async () => {
    const { articles, skipped } = await svc.crossrefUrlRows(admin, BASE);
    expect(articles.some((a) => a.doi === "10.5555/ea.37.2.006")).toBe(false);
    expect(countOf(skipped, "(no status)")).toBe(1);
    expect(countOf(skipped, "assigned")).toBe(1);
    expect(countOf(skipped, "error")).toBe(1);
    // The row with no DOI at all is not "skipped": there was nothing to carry.
    expect(skipped.reduce((n, s) => n + s.count, 0)).toBe(3);
  });

});
