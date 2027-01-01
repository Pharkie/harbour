import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Crossref takes a contributor's name as published: a byline printed under an
// earlier name deposits that name, not the author's current one. The creds are
// faked through a mock of lib/env.js and fetch is stubbed to keep the XML, so
// nothing here can reach Crossref.

vi.mock("../../src/lib/env.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/lib/env.js")>();
  const fake: Record<string, string> = {
    CROSSREF_DEPOSITOR_USER: "test-depositor",
    CROSSREF_DEPOSITOR_PASS: "test-password",
    CROSSREF_DEPOSIT_URL: "http://127.0.0.1:9/deposits",
    CROSSREF_STATUS_URL: "http://127.0.0.1:9/status",
  };
  return { ...actual, env: (name: string) => fake[name] ?? actual.env(name) };
});

describe.skipIf(!hasDb)("Crossref deposit: the printed name (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let doi: typeof import("../../src/services/doi.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-0000000000e3", role: "superadmin" as const };
  const sent: string[] = [];

  beforeAll(async () => {
    db = await getTestDb();
    doi = await import("../../src/services/doi.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
    await grantRoles(admin.id, ["superadmin"]);
    vi.stubGlobal("fetch", async (_url: string, init: { body: FormData }) => {
      sent.push(await (init.body.get("mdFile") as Blob).text());
      return new Response("ok", { status: 200 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("deposits the name the article was printed under, else the author's name", async () => {
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 20, number: 1, slug: "ea-20-1", publishedAt: new Date("2009-01-01T00:00:00Z") }).returning();
    const [art] = await db
      .insert(schema.journalArticles)
      .values({ title: "On shame", slug: "on-shame", access: "open", issueId: issue!.id, publishedAt: new Date("2009-01-01T00:00:00Z") })
      .returning();
    const [lemma] = await db.insert(schema.journalAuthors).values({ name: "Margherita Penna" }).returning();
    const [other] = await db.insert(schema.journalAuthors).values({ name: "Simon du Preez" }).returning();
    await db.insert(schema.articleAuthors).values([
      { articleId: art!.id, authorId: lemma!.id, position: 0, printedName: "Margherita Penna-Wright" },
      { articleId: art!.id, authorId: other!.id, position: 1 },
    ]);

    const r = await doi.submitDoi(admin, art!.id);
    expect(r.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("<surname>Penna-Wright</surname>");
    expect(sent[0]).toContain("du Preez");
    expect(sent[0]).not.toMatch(/<surname>Penna<\/surname>/);
  });

  it("🛑 marks the DOI stale, not submitted, when the article changed while it was being sent", async () => {
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 20, number: 1, slug: "ea-20-1", publishedAt: new Date("2009-01-01T00:00:00Z") }).returning();
    const [art] = await db
      .insert(schema.journalArticles)
      .values({ title: "On shame", slug: "on-shame", access: "open", issueId: issue!.id, publishedAt: new Date("2009-01-01T00:00:00Z"), firstPage: 5, lastPage: 9 })
      .returning();
    const status = async () => (await db.select({ s: schema.journalArticles.doiStatus }).from(schema.journalArticles))[0]!.s;

    await doi.submitDoi(admin, art!.id);
    expect(await status()).toBe("submitted");

    const { setArticlePages } = await import("../../src/services/article-corrections.js");
    vi.stubGlobal("fetch", async () => {
      await setArticlePages(admin, art!.id, { firstPage: 5, lastPage: 10 });
      return new Response("ok", { status: 200 });
    });
    expect((await doi.submitDoi(admin, art!.id)).ok).toBe(true);
    expect(await status()).toBe("stale");
  });

  const dated = new Date("2009-01-01T00:00:00Z");

  it("🛑 marks an issue's own DOI stale when the issue changed while it was being sent", async () => {
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 40, number: 1, slug: "ea-40-1", publishedAt: dated }).returning();
    vi.stubGlobal("fetch", async () => {
      await db.update(schema.journalIssues).set({ title: "Retitled" });
      return new Response("ok", { status: 200 });
    });
    expect((await doi.submitIssueOwnDoi(admin, issue!.id)).ok).toBe(true);
    expect((await db.select().from(schema.journalIssues))[0]!.doiStatus).toBe("stale");
  });

  it("🛑 never marks registered a batch that has been replaced while it was polled", async () => {
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 40, number: 1, slug: "ea-40-1", publishedAt: dated, doi: "10.1/i", doiStatus: "submitted", doiBatchId: "first-issue" }).returning();
    const [art] = await db.insert(schema.journalArticles).values({ title: "T", slug: "t", publishedAt: dated, doi: "10.1/t", doiStatus: "submitted", doiBatchId: "first-article" }).returning();
    vi.stubGlobal("fetch", async (url: string) => {
      const polled = url.includes("first-issue") ? schema.journalIssues : schema.journalArticles;
      await db.update(polled).set({ doiBatchId: "second" });
      return new Response('<doi_batch_diagnostic status="completed"><record_diagnostic status="Success"/></doi_batch_diagnostic>', { status: 200 });
    });
    await doi.checkDoiStatus(admin, art!.id);
    await doi.checkIssueOwnDoi(admin, issue!.id);
    expect((await db.select().from(schema.journalArticles))[0]!.doiStatus).toBe("submitted");
    expect((await db.select().from(schema.journalIssues))[0]!.doiStatus).toBe("submitted");
  });
});
