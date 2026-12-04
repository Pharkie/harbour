import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// An issue's editor name links to their Find a therapist profile only while the
// profile exists: opted in AND listed (live membership on a tier with a listing).
describe.skipIf(!hasDb)("issue editors link only to a listed profile (integration)", () => {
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

  it("links a listed editor and leaves an opted-in but lapsed editor as plain text", async () => {
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning();
    const editor = async (slug: string, status: "active" | "lapsed") => {
      const [m] = await db.insert(schema.members).values({ email: `${slug}@example.com`, firstName: "Ed", lastName: slug, slug, directoryOptIn: true }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status });
      return m!.id;
    };
    const listedId = await editor("listed-editor", "active");
    const lapsedId = await editor("lapsed-editor", "lapsed");
    const [issue] = await db
      .insert(schema.journalIssues)
      .values({ volume: 37, number: 2, title: "Existential Analysis", slug: "ea-37-2", publishedAt: new Date(Date.now() - 86_400_000) })
      .returning();
    await db.insert(schema.journalIssueEditors).values([
      { issueId: issue!.id, name: "Ed Listed", memberId: listedId, position: 0 },
      { issueId: issue!.id, name: "Ed Lapsed", memberId: lapsedId, position: 1 },
      { issueId: issue!.id, name: "Not A Member", memberId: null, position: 2 },
    ]);

    const view = await svc.getIssueWithToc("ea-37-2");
    expect(view?.issue.editorsLinked).toEqual([
      { name: "Ed Listed", slug: "listed-editor" },
      { name: "Ed Lapsed", slug: null },
      { name: "Not A Member", slug: null },
    ]);
  });
});
