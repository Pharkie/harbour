import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The admin issue record's article list carries the two things staff read an
// issue by, its editorial sections and each article's access, in the same order
// the public issue page prints the table of contents.
describe.skipIf(!hasDb)("admin issue articles (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  /** The Society's real sections, in their production running order. */
  async function seed() {
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 37, number: 2, title: "Autumn", slug: "ea-37-2" }).returning();
    const [editorial] = await db.insert(schema.journalSections).values({ title: "Editorial", position: 0 }).returning();
    const [articles] = await db.insert(schema.journalSections).values({ title: "Articles", position: 1 }).returning();
    const [reviews] = await db.insert(schema.journalSections).values({ title: "Book Reviews", position: 3 }).returning();
    // Inserted OUT of editorial order, and with titles whose alphabetical order
    // is a third order again, so neither can pass by accident.
    await db.insert(schema.journalArticles).values({ title: "Zeta review", slug: "zeta-review", access: "open", issueId: issue!.id, sectionId: reviews!.id });
    await db.insert(schema.journalArticles).values({ title: "Alpha paper", slug: "alpha-paper", access: "paywall", issueId: issue!.id, sectionId: articles!.id });
    await db.insert(schema.journalArticles).values({ title: "Beta paper", slug: "beta-paper", access: "paywall", issueId: issue!.id, sectionId: articles!.id });
    await db.insert(schema.journalArticles).values({ title: "Mu editorial", slug: "mu-editorial", access: "open", issueId: issue!.id, sectionId: editorial!.id });
    await db.insert(schema.journalArticles).values({ title: "Nu loose end", slug: "nu-loose-end", access: "paywall", issueId: issue!.id });
    return issue!;
  }

  it("lists articles in editorial order, unsectioned last, with each one's access", async () => {
    const issue = await seed();
    const full = await svc.getIssueForAdmin(admin, issue.id);
    expect(full!.articles.map((a) => a.title)).toEqual(["Mu editorial", "Alpha paper", "Beta paper", "Zeta review", "Nu loose end"]);
    expect(full!.articles.map((a) => a.section)).toEqual(["Editorial", "Articles", "Articles", "Book Reviews", null]);
    expect(full!.articles.map((a) => a.access)).toEqual(["open", "paywall", "paywall", "open", "paywall"]);
  });

  it("orders the same way the public table of contents does", async () => {
    const issue = await seed();
    // The public TOC only serves a published issue and its published articles,
    // so publish both and compare the orders directly: one issue, one running
    // order.
    await db.update(schema.journalIssues).set({ publishedAt: new Date("2026-01-01") });
    await db.update(schema.journalArticles).set({ publishedAt: new Date("2026-01-01") });
    const full = await svc.getIssueForAdmin(admin, issue.id);
    const pub = await svc.getIssueWithToc("ea-37-2");
    expect(pub!.toc.map((t) => t.title)).toEqual(full!.articles.map((a) => a.title));
    expect(pub!.toc.map((t) => t.section)).toEqual(full!.articles.map((a) => a.section));
  });
});
