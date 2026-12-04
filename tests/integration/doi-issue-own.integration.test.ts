import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The issue's OWN DOI, and the guard that stops Harbour minting a duplicate of
// one OJS already registered.
//
// An OJS-born issue can have a DOI live at Crossref that Harbour's backfill never
// recorded, so an empty `doi` column does not mean "never minted". Minting would
// put a second, permanent DOI beside the first. The guard is on OJS PROVENANCE,
// not on emptiness, because emptiness is exactly what the trap looks like.
describe.skipIf(!hasDb)("issue's own DOI (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let doi: typeof import("../../src/services/doi.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000e2", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    doi = await import("../../src/services/doi.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin2@example.com", firstName: "Ad", lastName: "Min" });
    await db.insert(schema.journalIssues).values([
      // Came from OJS and its DOI has not been backfilled — 37.2's situation.
      { sourceRef: "ojs:issue:477", volume: 37, number: 2, slug: "37-2", title: "Vol 37 No 2", publishedAt: new Date("2025-07-01T00:00:00Z") },
      // Came from OJS and the backfill did reach it.
      { sourceRef: "ojs:issue:476", volume: 37, number: 1, slug: "37-1", title: "Vol 37 No 1", doi: "10.5555/h5034k56", doiStatus: "registered" },
      // Published through the pipeline — the post-cut-over shape.
      { sourceRef: "pipeline:38.1", volume: 38, number: 1, slug: "38-1", title: "Vol 38 No 1" },
      // No provenance at all.
      { sourceRef: null, volume: 39, number: 1, slug: "39-1", title: "Vol 39 No 1" },
    ]);
  });

  const idOf = async (slug: string) => (await db.select({ id: schema.journalIssues.id }).from(schema.journalIssues).where(eq(schema.journalIssues.slug, slug)))[0]!.id;

  it("refuses to mint for an OJS-born issue whose DOI has not been backfilled", async () => {
    await expect(doi.assignIssueOwnDoi(admin, await idOf("37-2"))).rejects.toMatchObject({ code: "invalid" });
    // Submit assigns first, so it is closed too.
    await expect(doi.submitIssueOwnDoi(admin, await idOf("37-2"))).rejects.toMatchObject({ code: "invalid" });
    // And nothing was written — the refusal must not leave a half-assigned row.
    const [row] = await db.select().from(schema.journalIssues).where(eq(schema.journalIssues.slug, "37-2"));
    expect(row!.doi).toBeNull();
    expect(row!.doiStatus).toBeNull();
  });

  it("mints for a pipeline-published issue, and returns the DOI an OJS issue already has", async () => {
    const { doi: minted } = await doi.assignIssueOwnDoi(admin, await idOf("38-1"));
    expect(minted).toMatch(/\/ea\.38\.1$/);
    // The guard sits AFTER the idempotent early return, so a backfilled issue is
    // unaffected and re-deposit works for the whole archive.
    expect(await doi.assignIssueOwnDoi(admin, await idOf("37-1"))).toEqual({ doi: "10.5555/h5034k56" });
  });

});
