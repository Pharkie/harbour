import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { JointReview } from "../../src/lib/joint-reviews.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The joint-review retirement (scripts/ops/retire-joint-reviews.ts): it deletes
// records, so the run is pinned here on two groups: the kept item's new title,
// fields and pages, a run-on body cut at the next review, readership summed,
// related links re-pointed, the retired rows gone, and nothing at all written
// by a dry run or a refused run.
describe.skipIf(!hasDb)("retire joint reviews (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal-retire.js");
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };

  const PARA_A =
    "<p>The first of these two books sets out the argument at length, and the reviewer weighs it carefully against the second, which takes a quite different view of the same ground and reaches its own conclusions.</p>";
  const PARA_NEXT = "<p>This later review opens with a long paragraph of its own that the run-on carried into the review printed before it.</p>";

  const item = (n: string, ojsId: number) => ({ doi: `10.5555/${n}`, ojsId, slug: `book-review-${n}`, book: `Book ${n.toUpperCase()}` });
  const groups: JointReview[] = [
    {
      issue: "30.2",
      pages: [10, 12],
      kept: item("k1", 1001),
      retired: [item("r1", 1002)],
      title: "Book Review: Book K1 / Book R1",
      reviewedWork: { title: "Book K1 / Book R1", authors: "A. Author / B. Author", publisher: "Press, 2001 / Press, 2002", year: null },
      corrections: [{ before: "weighs it carefully", after: "weighs it closely" }],
    },
    {
      issue: "30.2",
      pages: [20, 22],
      keptLastPageWas: 23,
      kept: item("k2", 1010),
      retired: [item("r2a", 1011), item("r2b", 1012)],
      title: "Book Review: Book K2 / Book R2A / Book R2B",
      reviewedWork: { title: "Book K2 / Book R2A / Book R2B", authors: "C. Author", publisher: "Press", year: 2010 },
    },
  ];

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal-retire.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  async function seed(opts: { r1LastPage?: number } = {}) {
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 30, number: 2, title: "Autumn", slug: "ea-30-2" }).returning();
    const art = async (it: ReturnType<typeof item>, toc: number, first: number, last: number, body: string, title = `Book Review: ${it.book}`) =>
      (
        await db
          .insert(schema.journalArticles)
          .values({ title, slug: it.slug, doi: it.doi, sourceRef: `ojs:sub:${it.ojsId}`, access: "open", issueId: issue!.id, tocPosition: toc, firstPage: first, lastPage: last, bodyHtml: body })
          .returning()
      )[0]!;
    const k1 = await art(groups[0]!.kept, 1, 10, 12, `${PARA_A}<p><strong>A. Reviewer</strong></p><p>* Next Review Title Here by D. Author</p>${PARA_NEXT}`);
    const r1 = await art(groups[0]!.retired[0]!, 2, 10, opts.r1LastPage ?? 12, PARA_A);
    const next = await art(item("nx", 1003), 3, 12, 14, PARA_NEXT, "Book Review: Next Review Title Here");
    const k2 = await art(groups[1]!.kept, 4, 20, 23, PARA_A);
    const r2a = await art(groups[1]!.retired[0]!, 5, 20, 22, PARA_A);
    const r2b = await art(groups[1]!.retired[1]!, 6, 20, 22, PARA_A);
    const other = await art(item("other", 1020), 7, 30, 31, "<p>Another article.</p>");
    await db.insert(schema.relatedArticles).values([
      { articleId: other.id, relatedId: r1.id, position: 1 },
      { articleId: other.id, relatedId: r2a.id, position: 2 },
      { articleId: other.id, relatedId: r2b.id, position: 3 },
      { articleId: next.id, relatedId: k2.id, position: 1 },
      { articleId: next.id, relatedId: r2a.id, position: 2 },
    ]);
    await db.insert(schema.articleUsageDaily).values([
      { articleId: k1.id, day: "2026-08-01", importedPageViews: 3 },
      { articleId: r1.id, day: "2026-08-01", importedPageViews: 2, importedDownloads: 1 },
      { articleId: r1.id, day: "2026-08-02", pageViews: 4 },
    ]);
    return { k1, r1, next, k2, r2a, r2b, other };
  }

  it("makes one item per group and deletes the retired ones, and a re-run changes nothing", async () => {
    const s = await seed();
    const report = await svc.retireJointReviews(admin, { commit: true, reason: "test", groups });
    expect(report.refused).toEqual([]);
    expect(report.committed).toBe(true);
    expect(report.groups).toHaveLength(2);

    const [k1] = await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.id, s.k1.id));
    expect(k1).toMatchObject({ title: "Book Review: Book K1 / Book R1", reviewedWorkTitle: "Book K1 / Book R1", reviewedWorkYear: null, firstPage: 10, lastPage: 12 });
    // The run-on into the next review is cut at its header; the reviewer's signature stays.
    // ...and its listed wording is corrected to print.
    expect(k1!.bodyHtml).toBe(`${PARA_A.replace("weighs it carefully", "weighs it closely")}<p><strong>A. Reviewer</strong></p>`);
    expect(report.groups[0]!.printCorrections).toBe(1);
    const [k2] = await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.id, s.k2.id));
    expect(k2).toMatchObject({ lastPage: 22, bodyHtml: PARA_A, reviewedWorkYear: 2010 });

    // The earlier title and body are kept as a version.
    const revs = await db.select().from(schema.articleRevisions).where(eq(schema.articleRevisions.articleId, s.k1.id));
    expect(revs).toHaveLength(1);
    expect(revs[0]!.title).toBe("Book Review: Book K1");

    const left = await db.select({ id: schema.journalArticles.id }).from(schema.journalArticles).where(inArray(schema.journalArticles.id, [s.r1.id, s.r2a.id, s.r2b.id]));
    expect(left).toEqual([]);

    // Readership: the same day added up, the other day moved.
    const usage = await db.select().from(schema.articleUsageDaily).where(eq(schema.articleUsageDaily.articleId, s.k1.id));
    const byDay = Object.fromEntries(usage.map((u) => [u.day, u]));
    expect(byDay["2026-08-01"]).toMatchObject({ importedPageViews: 5, importedDownloads: 1 });
    expect(byDay["2026-08-02"]).toMatchObject({ pageViews: 4 });

    // Related: one link per article to the kept review, never two, never to itself.
    const rel = await db.select().from(schema.relatedArticles);
    const pairs = rel.map((r) => `${r.articleId === s.other.id ? "other" : "next"}->${r.relatedId === s.k1.id ? "k1" : r.relatedId === s.k2.id ? "k2" : r.relatedId}`).sort();
    expect(pairs).toEqual(["next->k2", "other->k1", "other->k2"]);

    const again = await svc.retireJointReviews(admin, { commit: true, reason: "test", groups });
    expect(again.groups).toEqual([]);
    expect(again.alreadyRetired).toHaveLength(2);
    expect(again.refused).toEqual([]);
  });

  it("writes nothing on a dry run", async () => {
    const s = await seed();
    const report = await svc.retireJointReviews(admin, { commit: false, reason: "test", groups });
    expect(report.refused).toEqual([]);
    expect(report.groups.map((g) => g.retired.length)).toEqual([1, 2]);
    expect(report.groups[0]!.runOnCut?.nextDoi).toBe("10.5555/nx");
    expect(report.committed).toBe(false);
    const [k1] = await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.id, s.k1.id));
    expect(k1!.title).toBe("Book Review: Book K1");
    expect(await db.select().from(schema.journalArticles)).toHaveLength(7);
    expect(await db.select().from(schema.articleRevisions)).toHaveLength(0);
  });

  it("refuses the whole run when a group's pages differ from the list, and writes nothing", async () => {
    const s = await seed({ r1LastPage: 13 });
    const report = await svc.retireJointReviews(admin, { commit: true, reason: "test", groups });
    expect(report.committed).toBe(false);
    expect(report.refused).toEqual(["30.2 10.5555/k1: 10.5555/r1 is pp 10-13, the list says 10-12"]);
    // The second group was fine, and is still not written.
    expect(await db.select().from(schema.journalArticles)).toHaveLength(7);
    const [k2] = await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.id, s.k2.id));
    expect(k2!.lastPage).toBe(23);
  });

  it("refuses the whole run when a print correction's text is not in the kept body", async () => {
    await seed();
    const wrong = [{ ...groups[0]!, corrections: [{ before: "not in the body", after: "x" }] }, groups[1]!];
    const report = await svc.retireJointReviews(admin, { commit: true, reason: "test", groups: wrong });
    expect(report.committed).toBe(false);
    expect(report.refused).toEqual(['30.2 10.5555/k1: the kept body has "not in the body" 0 times, not once']);
    expect(await db.select().from(schema.journalArticles)).toHaveLength(7);
  });
});
