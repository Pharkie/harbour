import { asc, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// assignDoi's suffix is the issue's RUNNING order — ea.38.1.001 is the article
// printed first. Every article in an issue shares the issue date, so ordering by
// date falls through to alphabetical; a suffix that looks positional and is not
// misleads whoever reads it later.
//
// The page numbers below are 37.2's real ones, including the two book reviews
// that BOTH start on p445. That pair is why firstPage alone is not enough and
// sourceRef breaks the tie.
describe.skipIf(!hasDb)("assignDoi suffix follows the running order (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let doi: typeof import("../../src/services/doi.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };
  const issueId = "00000000-0000-0000-0000-0000000000d2";

  // (running order, first page, title) — 37.2's real shape, abridged.
  const ARTICLES: [number, number, string][] = [
    [1, 236, "Editorial"],
    [2, 241, "Psychophobia: How does it come into our practice"],
    [3, 249, "The Time of Exercise and the Ethics of Acceleration"],
    [4, 259, "Eschatology and Existential Psychotherapy"],
    [5, 274, "An Exploration of Sartre's Look"],
    [20, 438, "Book Review: Glass Hearts & Paper Bread"],
    [21, 445, "Book Review: Morning and Evening"],
    [22, 445, "Book Review: A Silence Beyond Words"],
  ];

  beforeAll(async () => {
    db = await getTestDb();
    doi = await import("../../src/services/doi.js");
    schema = await import("../../src/db/schema/index.js");
  });

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({
      id: admin.id, email: "doi-order@example.com", firstName: "D", lastName: "O",
    });
    await db.insert(schema.journalIssues).values({
      id: issueId, sourceRef: "pipeline:38.1", volume: 38, number: 1,
      slug: "38-1", publishedAt: new Date("2027-01-01"),
    });
    for (const [order, page, title] of ARTICLES) {
      await db.insert(schema.journalArticles).values({
        issueId,
        sourceRef: `pipeline:38.1:${String(order).padStart(2, "0")}`,
        slug: `a-${order}`,
        title,
        firstPage: page,
        // Every article in an issue carries the issue's date — the thing that
        // made the old ordering collapse to alphabetical.
        publishedAt: new Date("2027-01-01"),
        access: "open",
      });
    }
  });

  afterAll(async () => {
    await resetDb();
  });

  const assignAll = async (): Promise<{ ref: string; doi: string }[]> => {
    const rows = await db
      .select({ id: schema.journalArticles.id, ref: schema.journalArticles.sourceRef })
      .from(schema.journalArticles)
      .where(like(schema.journalArticles.sourceRef, "pipeline:38.1:%"))
      .orderBy(asc(schema.journalArticles.sourceRef));
    const out: { ref: string; doi: string }[] = [];
    for (const r of rows) out.push({ ref: r.ref ?? "", doi: (await doi.assignDoi(admin, r.id)).doi });
    return out;
  };

  it("numbers by running order, not alphabetically", async () => {
    const assigned = await assignAll();

    // Editorial is printed first, so it is .001. The list runs in printed order,
    // so the two p445 book reviews are .007 and .008 in that order too.
    expect(assigned.find((a) => a.ref.endsWith(":01"))?.doi).toMatch(/\/ea\.38\.1\.001$/);
    expect(assigned.map((a) => a.doi.split(".").pop())).toEqual([
      "001", "002", "003", "004", "005", "006", "007", "008",
    ]);
  });

  it("is idempotent — a second call returns the same DOI, never a second one", async () => {
    const first = await assignAll();
    const second = await assignAll();

    expect(second).toEqual(first);
    const rows = await db
      .select({ doi: schema.journalArticles.doi })
      .from(schema.journalArticles)
      .where(like(schema.journalArticles.sourceRef, "pipeline:38.1:%"));
    expect(new Set(rows.map((r) => r.doi)).size).toBe(ARTICLES.length);
  });
});
