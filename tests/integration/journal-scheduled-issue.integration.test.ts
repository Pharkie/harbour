import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// An issue dated in the future is SCHEDULED, not published, and must be invisible
// to every public surface. `issues[0]` is what /journal, the homepage and
// /account read as "the current issue", so a scheduled issue leaking into the
// list replaces the current issue with an empty one.
describe.skipIf(!hasDb)("a scheduled issue stays off the public site (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const DAY = 24 * 60 * 60 * 1000;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  // The out issue carries articles; the scheduled one is empty — so "the
  // landing has articles" is the thing under test.
  async function seed() {
    const [out] = await db
      .insert(schema.journalIssues)
      .values({ volume: 37, number: 2, title: "Existential Analysis", slug: "ea-37-2", publishedAt: new Date(Date.now() - 30 * DAY) })
      .returning();
    await db.insert(schema.journalArticles).values([
      { title: "A published piece", slug: "a-published-piece", access: "open", issueId: out!.id, publishedAt: new Date(Date.now() - 30 * DAY) },
      { title: "Another published piece", slug: "another-published-piece", access: "open", issueId: out!.id, publishedAt: new Date(Date.now() - 30 * DAY) },
    ]);
    const [scheduled] = await db
      .insert(schema.journalIssues)
      .values({ volume: 55, number: 1, title: "Test", slug: "ea-55-1", publishedAt: new Date(Date.now() + 5 * DAY) })
      .returning();
    // 🛑 THE SCHEDULED ISSUE MUST CARRY AN ARTICLE, or the article half of the
    // case is never constructed. The date is the ISSUE's, because that is what
    // journal-import.ts stamps on each article.
    const [embargoed] = await db
      .insert(schema.journalArticles)
      .values({
        title: "Not out yet",
        slug: "not-out-yet",
        access: "open",
        issueId: scheduled!.id,
        publishedAt: new Date(Date.now() + 5 * DAY),
      })
      .returning();
    const [undated] = await db
      .insert(schema.journalIssues)
      .values({ volume: 56, number: 1, title: "No date", slug: "ea-56-1", publishedAt: null })
      .returning();
    return { out: out!, scheduled: scheduled!, undated: undated!, embargoed: embargoed! };
  }

  it("keeps a scheduled or undated issue, and a scheduled article, off every public surface", async () => {
    const { out, scheduled, undated, embargoed } = await seed();

    // The public list, and so the current issue.
    const issues = await svc.listIssues();
    const slugs = issues.map((i) => i.slug);
    expect(slugs).toContain(out.slug);
    expect(slugs).not.toContain(scheduled.slug);
    expect(slugs).not.toContain(undated.slug);
    expect(issues[0]?.slug).toBe(out.slug);
    expect((await svc.getIssueWithToc(issues[0]!.slug))?.toc.length ?? 0).toBeGreaterThan(0);

    // Its URL, and its article's.
    expect(await svc.getIssueWithToc(scheduled.slug)).toBeNull();
    expect(await svc.getIssueWithToc(undated.slug)).toBeNull();
    expect(await svc.getArticleBySlug(embargoed.slug)).toBeNull();

    // Search and the sitemap.
    const found = await svc.searchArticlesFaceted({ q: "Not out yet", sections: [], decades: [], access: [], limit: 25, offset: 0 });
    expect(found.entries.map((r) => r.slug)).not.toContain(embargoed.slug);
    expect((await svc.listPublishedArticleRefs()).map((r) => r.slug)).not.toContain(embargoed.slug);

    // The Archive Checker serves members the body and PDF. Staff pass the same
    // `hasReadAccess` gate as an active member; the query does not branch on role.
    const checker = await import("../../src/services/archive-checker.js");
    const staff = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };
    expect((await checker.listForChecker(staff)).map((a) => a.id)).not.toContain(embargoed.id);
  });

  // The article page's "Buy the whole issue (N articles)" counts what the buyer
  // gets, the issue page's table of contents: never an undated draft.
  it("counts only an issue's published articles on the article page's issue purchase", async () => {
    const { out } = await seed();
    await db.insert(schema.journalArticles).values({ title: "A draft", slug: "a-draft", access: "open", issueId: out.id, publishedAt: null });
    const article = await svc.getArticleBySlug("a-published-piece");
    expect(article?.issue?.articleCount).toBe(2);
    expect(article?.issue?.articleCount).toBe((await svc.getIssueWithToc(out.slug))?.toc.length);
  });

  it("still shows a scheduled issue to the admin, which is where it is edited", async () => {
    const { scheduled } = await seed();
    const admin = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };
    const slugs = (await svc.listIssuesForAdmin(admin)).map((i) => i.slug);
    expect(slugs).toContain(scheduled.slug);
  });
});
