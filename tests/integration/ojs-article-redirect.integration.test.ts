import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// An old OJS article address reaches its own Harbour article, found by
// `source_ref` "ojs:sub:<id>"; a download reaches its PDF. Real rows in a
// throwaway DB.
describe.skipIf(!hasDb)("OJS article redirects (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/ojs-article-redirect.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/ojs-article-redirect.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    svc.clearOjsArticleTargets();
  });

  const past = (days: number) => new Date(Date.now() - days * 86_400_000);
  const page = (location: string) => ({ kind: "redirect", status: 301, location });

  async function seed() {
    const [withPdf] = await db
      .insert(schema.journalArticles)
      .values({ title: "With PDF", slug: "with-pdf", sourceRef: "ojs:sub:9819", publishedAt: past(1) })
      .returning();
    const [noPdf] = await db
      .insert(schema.journalArticles)
      .values({ title: "Text only", slug: "text-only", sourceRef: "ojs:sub:9826", publishedAt: past(1) })
      .returning();
    await db.insert(schema.journalArticles).values([
      { title: "Draft", slug: "a-draft", sourceRef: "ojs:sub:9900", publishedAt: null },
      // A malformed ref, which must not stand in for id 0.
      { title: "No id", slug: "no-id", sourceRef: "ojs:sub:", publishedAt: past(1) },
    ]);
    const [pdf] = await db
      .insert(schema.articleGalleys)
      .values({ articleId: withPdf!.id, format: "pdf", fileKey: `journal/${withPdf!.id}/pdf.pdf`, mime: "application/pdf" })
      .returning();
    await db
      .insert(schema.articleGalleys)
      .values({ articleId: noPdf!.id, format: "html", fileKey: `journal/${noPdf!.id}/html.html`, mime: "text/html" });
    return { pdf: pdf! };
  }

  it("301s a page, 302s a download to its PDF, and 301s a download with no PDF to the page", async () => {
    const { pdf } = await seed();
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: false })).toEqual(page("/journal/with-pdf"));
    // 302: the galley's id changes when its PDF is replaced, so it is never cached for good.
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: true })).toEqual({ kind: "redirect", status: 302, location: `/api/journal/galley/${pdf.id}` });
    expect(await svc.ojsArticleRedirect({ ojsId: 9826, download: true })).toEqual(page("/journal/text-only"));
  });

  it("knows no unknown id, no unpublished article and no malformed ref", async () => {
    await seed();
    expect(await svc.ojsArticleRedirect({ ojsId: 1, download: false })).toEqual({ kind: "unknown" });
    expect(await svc.ojsArticleRedirect({ ojsId: 9900, download: false })).toEqual({ kind: "unknown" });
    expect(await svc.ojsArticleRedirect({ ojsId: 0, download: false })).toEqual({ kind: "unknown" });
  });

  it("sends a shared OJS id to the oldest article, every time", async () => {
    await db.insert(schema.journalArticles).values([
      { title: "Newer", slug: "newer", sourceRef: "ojs:sub:5000", publishedAt: past(1), createdAt: past(1) },
      { title: "Older", slug: "older", sourceRef: "ojs:sub:5000", publishedAt: past(1), createdAt: past(5) },
    ]);
    expect(await svc.ojsArticleRedirect({ ojsId: 5000, download: false })).toEqual(page("/journal/older"));
  });

  it("answers unavailable, never unknown, when the map cannot be read or hangs", async () => {
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: false }, { load: () => Promise.reject(new Error("db down")) })).toEqual({ kind: "unavailable" });
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: false }, { load: () => new Promise(() => {}), timeoutMs: 50 })).toEqual({ kind: "unavailable" });
    // The failure is not kept: the next request reads the table.
    await seed();
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: false })).toEqual(page("/journal/with-pdf"));
  });

  it("looks nothing up while the site or the journal is offline", async () => {
    await seed();
    const [row] = await db.update(schema.appSettings).set({ siteOffline: true }).returning();
    expect(row, "no settings row to switch").toBeDefined();
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: false })).toEqual({ kind: "offline" });
    await db.update(schema.appSettings).set({ siteOffline: false, sectionsOffline: '["journal"]' });
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: false })).toEqual({ kind: "offline" });
    await db.update(schema.appSettings).set({ sectionsOffline: "[]" });
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: false })).toEqual(page("/journal/with-pdf"));
  });

  it("holds the map, and reads it again once cleared", async () => {
    await seed();
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: false })).toEqual(page("/journal/with-pdf"));
    await db.update(schema.journalArticles).set({ slug: "renamed" }).where(eq(schema.journalArticles.slug, "with-pdf"));
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: false })).toEqual(page("/journal/with-pdf"));
    svc.clearOjsArticleTargets();
    expect(await svc.ojsArticleRedirect({ ojsId: 9819, download: false })).toEqual(page("/journal/renamed"));
  });
});
