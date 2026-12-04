import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Cut-over DOI re-deposit (the pg-boss mass path), tested at the service layer.
// Crossref is dormant in tests (no creds), so redepositAllStale must REFUSE to
// queue — proving the "keys-on" gate — and the deposit worker must no-op without
// throwing. markImportedDoisStale flags only registered/submitted DOIs, the
// articles' and the issues' own. What redepositAllStale queues once the creds
// are set is in doi-redeposit-queued.integration.test.ts.
describe.skipIf(!hasDb)("DOI re-deposit (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let doi: typeof import("../../src/services/doi.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000e1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    doi = await import("../../src/services/doi.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
    await grantRoles(admin.id, ["superadmin"]);
    await db.insert(schema.journalArticles).values([
      { title: "Reg", slug: "reg", publishedAt: new Date("2025-07-01T00:00:00Z"), doi: "10.x/ea.1", doiStatus: "registered" },
      { title: "Sub", slug: "sub", publishedAt: new Date("2025-07-01T00:00:00Z"), doi: "10.x/ea.2", doiStatus: "submitted" },
      { title: "Assigned", slug: "assigned", publishedAt: new Date("2025-07-01T00:00:00Z"), doi: "10.x/ea.3", doiStatus: "assigned" },
      { title: "Err", slug: "err", publishedAt: new Date("2025-07-01T00:00:00Z"), doi: "10.x/ea.4", doiStatus: "error" },
      { title: "NoDoi", slug: "nodoi", publishedAt: new Date("2025-07-01T00:00:00Z"), doi: null, doiStatus: null },
    ]);
    // The 68 OJS issue DOIs arrive `registered` from the backfill
    // (scripts/migrate/backfill-ojs-issue-meta.sh).
    await db.insert(schema.journalIssues).values([
      { slug: "i-reg", sourceRef: "ojs:issue:1", publishedAt: new Date("2025-07-01T00:00:00Z"), doi: "10.x/i.1", doiStatus: "registered" },
      { slug: "i-sub", sourceRef: "pipeline:2.1", publishedAt: new Date("2025-07-01T00:00:00Z"), doi: "10.x/i.2", doiStatus: "submitted" },
      { slug: "i-assigned", sourceRef: "pipeline:2.2", publishedAt: new Date("2025-07-01T00:00:00Z"), doi: "10.x/i.3", doiStatus: "assigned" },
      { slug: "i-nodoi", sourceRef: "ojs:issue:4", publishedAt: new Date("2025-07-01T00:00:00Z"), doi: null, doiStatus: null },
    ]);
  });

  const statusOf = async (slug: string) => (await db.select({ s: schema.journalArticles.doiStatus }).from(schema.journalArticles).where(eq(schema.journalArticles.slug, slug)))[0]!.s;

  const issueStatusOf = async (slug: string) => (await db.select({ s: schema.journalIssues.doiStatus }).from(schema.journalIssues).where(eq(schema.journalIssues.slug, slug)))[0]!.s;

  it("markImportedDoisStale flags only registered + submitted DOIs, articles' and issues'", async () => {
    expect(await doi.markImportedDoisStale(admin)).toEqual({ articles: 2, issues: 2 });
    expect(await statusOf("reg")).toBe("stale");
    expect(await statusOf("sub")).toBe("stale");
    expect(await statusOf("assigned")).toBe("assigned"); // untouched
    expect(await statusOf("err")).toBe("error");
    expect(await issueStatusOf("i-reg")).toBe("stale");
    expect(await issueStatusOf("i-sub")).toBe("stale");
    expect(await issueStatusOf("i-assigned")).toBe("assigned");
    expect(await issueStatusOf("i-nodoi")).toBeNull();
  });

  it("countDoisNeedingDeposit counts issue DOIs beside article ones, before and after marking", async () => {
    expect(await doi.countDoisNeedingDeposit(admin)).toEqual({ articles: 2, issues: 1 }); // assigned + error; the assigned issue
    await doi.markImportedDoisStale(admin);
    expect(await doi.countDoisNeedingDeposit(admin)).toEqual({ articles: 4, issues: 3 }); // every DOI; never the issue without one
  });

  it("redepositAllStale REFUSES to queue while Crossref is dormant (keys-on gate)", async () => {
    await doi.markImportedDoisStale(admin);
    const res = await doi.redepositAllStale(admin);
    expect(res).toEqual({ configured: false, queued: 0 }); // no creds → no jobs, no pg-boss
  });

  it("publishing an issue queues every article's DOI and the issue's own", async () => {
    const [iss] = await db.insert(schema.journalIssues).values({ slug: "v1n1", sourceRef: "pipeline:1.1" }).returning({ id: schema.journalIssues.id });
    await db.insert(schema.journalArticles).values([
      { title: "A1", slug: "a1", publishedAt: new Date("2025-07-01T00:00:00Z"), issueId: iss!.id },
      { title: "A2", slug: "a2", publishedAt: new Date("2025-07-01T00:00:00Z"), issueId: iss!.id },
    ]);
    // (the enqueue is a no-op under test; this asserts the selection)
    expect(await doi.depositPublishedIssue(admin, iss!.id)).toEqual({ queued: 3 });
  });
});
