import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 Set BEFORE services/storage.ts is imported — it reads STORAGE_DIR once, at
// module load, and defaults to /data/uploads, which does not exist on a laptop.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-revisions-"));

const hasDb = await testDbAvailable();

// Keeping the previous version of an article when a rebuild replaces it.
//
// The thing under test is NOT the row — it is that the superseded FILES survive.
// A galley's key is fixed per article (`journal/<articleId>/<format>.<ext>`), so
// the rebuild overwrites it; if the copy-aside does not happen, or happens to the
// same key, the old PDF is gone and the revision row points at the new bytes
// while claiming to be the old ones. That failure is silent, which is why the
// assertions below read the STORE, not the row.
describe.skipIf(!hasDb)("superseding an article (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/article-revisions.js");
  let storage: typeof import("../../src/services/storage.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };
  const member = { id: "00000000-0000-0000-0000-0000000000d2", role: "member" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/article-revisions.js");
    storage = await import("../../src/services/storage.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    // A real member row for the actor: the revision label stores the actor's
    // NAME (looked up here), not their uuid — same pattern as page versions.
    await db.insert(schema.members).values({ id: admin.id, email: "editor@example.com", firstName: "Journal", lastName: "Editor" });
  });

  const PDF = new TextEncoder().encode("%PDF-1.4 original\n%%EOF\n");
  const HTML = new TextEncoder().encode("<p>The original text.</p>");

  async function seedArticle() {
    const [issue] = await db
      .insert(schema.journalIssues)
      .values({ volume: 37, number: 2, title: "Existential Analysis", slug: "ea-37-2", publishedAt: new Date("2026-07-01") })
      .returning();
    const [article] = await db
      .insert(schema.journalArticles)
      .values({
        title: "Psychophobia in practice",
        slug: "psychophobia-in-practice",
        access: "open",
        issueId: issue!.id,
        publishedAt: new Date("2026-07-01"),
        bodyHtml: "<p>The original text.</p>",
      })
      .returning();

    // Real bytes at the real live keys, because those are what a rebuild
    // overwrites and what this feature has to preserve.
    await storage.putObject(`journal/${article!.id}/pdf.pdf`, PDF, "application/pdf");
    await storage.putObject(`journal/${article!.id}/html.html`, HTML, "text/html");
    await db.insert(schema.articleGalleys).values([
      { articleId: article!.id, format: "pdf", fileKey: `journal/${article!.id}/pdf.pdf`, mime: "application/pdf", sizeBytes: PDF.length },
      { articleId: article!.id, format: "html", fileKey: `journal/${article!.id}/html.html`, mime: "text/html", sizeBytes: HTML.length },
    ]);
    return article!;
  }

  it("keeps the old bytes at a key the rebuild will not touch", async () => {
    const article = await seedArticle();
    const revisionId = await svc.supersedeArticle(admin, article.id, { reason: "Author's name was misspelled." });

    const revisions = await svc.listArticleRevisions(admin, article.id);
    expect(revisions).toHaveLength(1);
    const keys = revisions[0]!.galleys.map((g) => g.storage_key);

    // 🛑 The archival key must NOT be the live key, or the rebuild destroys it.
    expect(keys).not.toContain(`journal/${article.id}/pdf.pdf`);
    expect(keys).toContain(svc.supersededKey(article.id, revisionId, "pdf", "pdf"));

    // And the bytes survive the rebuild overwriting the live key.
    await storage.putObject(`journal/${article.id}/pdf.pdf`, new TextEncoder().encode("%PDF-1.4 CORRECTED\n"), "application/pdf");
    const kept = await svc.getRevisionGalley(admin, revisionId, "pdf");
    expect(new TextDecoder().decode(kept!.bytes)).toContain("original");
    expect(new TextDecoder().decode((await storage.getObject(`journal/${article.id}/pdf.pdf`))!)).toContain("CORRECTED");
  });

  it("refuses, and changes nothing, when the current file is missing from storage", async () => {
    const article = await seedArticle();
    // The row says there is a PDF; the store disagrees. Recording a revision that
    // points at nothing would be worse than failing.
    await storage.deleteObject(`journal/${article.id}/pdf.pdf`);

    await expect(svc.supersedeArticle(admin, article.id, { reason: "x" })).rejects.toThrow(/missing from storage/i);
  });

  it("is staff-only", async () => {
    const article = await seedArticle();
    await expect(svc.supersedeArticle(member, article.id, { reason: "x" })).rejects.toThrow(/access/i);
    await expect(svc.listArticleRevisions(member, article.id)).rejects.toThrow(/access/i);
  });

  // A text fix leaves the PDF alone, so it must not copy the PDF, and the
  // revision must still hand back the right bytes for it — through every later
  // edit, not only while the file is still the live one.
  it("copies only the formats about to change, and restores the unchanged one from where it is", async () => {
    const article = await seedArticle();
    const live = `journal/${article.id}/pdf.pdf`;
    const dec = (b: Uint8Array | undefined | null) => new TextDecoder().decode(b!);

    // Edit 1 changes the HTML only.
    const r1 = await svc.supersedeArticle(admin, article.id, { reason: "text fix", changing: ["html"] });
    expect(await storage.getObject(svc.supersededKey(article.id, r1, "pdf", "pdf"))).toBeNull();
    expect(await storage.getObject(svc.supersededKey(article.id, r1, "html", "html"))).not.toBeNull();
    await storage.putObject(`journal/${article.id}/html.html`, new TextEncoder().encode("<p>fixed</p>"), "text/html");
    expect(dec((await svc.getRevisionGalley(admin, r1, "pdf"))?.bytes)).toContain("original");
    expect(dec((await svc.getRevisionGalley(admin, r1, "html"))?.bytes)).toContain("original text");

    // Edit 2 changes the PDF: it copies the PDF, and revision 1 now resolves to
    // that copy rather than to the (changed) live file.
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await svc.supersedeArticle(admin, article.id, { reason: "pdf fix", changing: ["pdf"] });
    await storage.putObject(live, new TextEncoder().encode("%PDF-1.4 CORRECTED\n"), "application/pdf");
    expect(dec((await svc.getRevisionGalley(admin, r2, "pdf"))?.bytes)).toContain("original");
    expect(dec((await svc.getRevisionGalley(admin, r1, "pdf"))?.bytes)).toContain("original");
    // Revision 2 left the HTML alone: it is the HTML edit 1 wrote.
    expect(dec((await svc.getRevisionGalley(admin, r2, "html"))?.bytes)).toContain("fixed");
  });

  it("the one-off drops only copies equal to the live file, and restores read the same bytes after", async () => {
    const { dedupeSupersededGalleys } = await import("../../src/services/article-revisions-dedupe.js");
    const article = await seedArticle();
    const live = `journal/${article.id}/pdf.pdf`;
    const dec = (b: Uint8Array | undefined | null) => new TextDecoder().decode(b!);

    // Two old-style revisions (every format copied) holding the live PDF's bytes.
    const a = await svc.supersedeArticle(admin, article.id, { reason: "a" });
    await new Promise((r) => setTimeout(r, 5));
    const b = await svc.supersedeArticle(admin, article.id, { reason: "b" });
    // A third, older in time than the live file but with different bytes.
    await storage.putObject(live, new TextEncoder().encode("%PDF-1.4 SECOND\n"), "application/pdf");
    await new Promise((r) => setTimeout(r, 5));
    const c = await svc.supersedeArticle(admin, article.id, { reason: "c" });
    await storage.putObject(live, new TextEncoder().encode("%PDF-1.4 THIRD\n"), "application/pdf");
    await new Promise((r) => setTimeout(r, 5));
    const d = await svc.supersedeArticle(admin, article.id, { reason: "d" }); // holds THIRD = live

    const before = Object.fromEntries(await Promise.all([a, b, c, d].map(async (id) => [id, dec((await svc.getRevisionGalley(admin, id, "pdf"))?.bytes)])));

    const dry = await dedupeSupersededGalleys({ commit: false });
    expect(dry.copies).toBe(1); // only d equals the live file; a and b equal each other, not the live one
    expect(await storage.getObject(svc.supersededKey(article.id, d, "pdf", "pdf"))).not.toBeNull();

    const done = await dedupeSupersededGalleys({ commit: true });
    expect(done.copies).toBe(1);
    expect(done.bytes).toBeGreaterThan(0);
    expect(await storage.getObject(svc.supersededKey(article.id, d, "pdf", "pdf"))).toBeNull();
    // Differing copies untouched.
    for (const id of [a, b, c]) expect(await storage.getObject(svc.supersededKey(article.id, id, "pdf", "pdf"))).not.toBeNull();
    // Every revision still gives the bytes it gave before.
    for (const id of [a, b, c, d]) expect(dec((await svc.getRevisionGalley(admin, id, "pdf"))?.bytes)).toBe(before[id]);
    // Idempotent.
    expect((await dedupeSupersededGalleys({ commit: true })).copies).toBe(0);
  });

  it("keeps an old PDF alive when the live file is later overwritten or deleted by any writer", async () => {
    const { dedupeSupersededGalleys } = await import("../../src/services/article-revisions-dedupe.js");
    const galleys = await import("../../src/services/galleys.js");
    const dec = (b: Uint8Array | undefined | null) => new TextDecoder().decode(b!);
    const article = await seedArticle();
    const live = `journal/${article.id}/pdf.pdf`;
    const a = await svc.supersedeArticle(admin, article.id, { reason: "a" });
    await new Promise((r) => setTimeout(r, 5));
    const b = await svc.supersedeArticle(admin, article.id, { reason: "b" });
    await dedupeSupersededGalleys({ commit: true });
    expect(await storage.getObject(svc.supersededKey(article.id, b, "pdf", "pdf"))).toBeNull();

    // Same bytes written again: nothing to keep.
    await storage.putObject(live, PDF, "application/pdf");
    expect(await storage.getObject(svc.supersededKey(article.id, b, "pdf", "pdf"))).toBeNull();

    // An in-place overwrite (citation DOI run, sanitise, import) keeps the old bytes.
    await storage.putObject(live, new TextEncoder().encode("%PDF-1.4 REWRITTEN\n"), "application/pdf");
    for (const id of [a, b]) expect(dec((await svc.getRevisionGalley(admin, id, "pdf"))?.bytes)).toContain("original");

    // And a delete, through the admin path, after another dedupe-style chain.
    const [g] = await db.select().from(schema.articleGalleys).where(eq(schema.articleGalleys.articleId, article.id));
    const pdfRow = (await db.select().from(schema.articleGalleys).where(eq(schema.articleGalleys.articleId, article.id))).find((x) => x.format === "pdf") ?? g!;
    await new Promise((r) => setTimeout(r, 5));
    const c = await svc.supersedeArticle(admin, article.id, { reason: "c", changing: ["html"] }); // pdf unchanged = REWRITTEN
    await galleys.deleteGalley(admin, pdfRow.id);
    expect(await storage.getObject(live)).toBeNull();
    expect(dec((await svc.getRevisionGalley(admin, c, "pdf"))?.bytes)).toContain("REWRITTEN");
    expect(dec((await svc.getRevisionGalley(admin, a, "pdf"))?.bytes)).toContain("original");
  });

  it("resolves an A to B to C chain of unchanged revisions, and a revision with no galleys at all", async () => {
    const article = await seedArticle();
    const dec = (b: Uint8Array | undefined | null) => new TextDecoder().decode(b!);
    const ids: string[] = [];
    for (const n of ["1", "2", "3"]) {
      ids.push(await svc.supersedeArticle(admin, article.id, { reason: n, changing: ["html"] }));
      await new Promise((r) => setTimeout(r, 5));
    }
    // journal-retire writes a revision with `galleys: []`.
    await db.insert(schema.articleRevisions).values({ articleId: article.id, title: "t", bodyHtml: "b", galleys: [], reason: "retire" });
    for (const id of ids) expect(dec((await svc.getRevisionGalley(admin, id, "pdf"))?.bytes)).toContain("original");
    // All three rely on the live file; the first change keeps it for them.
    await storage.putObject(`journal/${article.id}/pdf.pdf`, new TextEncoder().encode("%PDF-1.4 NEW\n"), "application/pdf");
    for (const id of ids) expect(dec((await svc.getRevisionGalley(admin, id, "pdf"))?.bytes)).toContain("original");
    // The unchanged entries hold no key a cleanup could mistake for the live file.
    const rows = await svc.listArticleRevisions(admin, article.id);
    const unchanged = rows.flatMap((r) => r.galleys).filter((g) => g.unchanged);
    expect(unchanged.every((g) => g.storage_key === "")).toBe(true);
  });

  it("refuses the write, leaving the old bytes, when the live file cannot be read or the copy cannot be made", async () => {
    const { dedupeSupersededGalleys } = await import("../../src/services/article-revisions-dedupe.js");
    const { mkdir, rm } = await import("node:fs/promises");
    const root = process.env.STORAGE_DIR!;
    const article = await seedArticle();
    const live = `journal/${article.id}/pdf.pdf`;
    const r = await svc.supersedeArticle(admin, article.id, { reason: "a", changing: ["html"] });
    const entryUnchanged = async () => (await svc.listArticleRevisions(admin, article.id))[0]!.galleys.find((g) => g.format === "pdf")!.unchanged === true;

    // The copy cannot be made: a DIRECTORY sits where the slot's file must go.
    const slot = join(root, svc.supersededKey(article.id, r, "pdf", "pdf"));
    await mkdir(slot, { recursive: true });
    await expect(storage.putObject(live, new TextEncoder().encode("%PDF-1.4 NEW\n"), "application/pdf")).resolves.toBe(false);
    expect(new TextDecoder().decode((await storage.getObject(live))!)).toContain("original");
    expect(await entryUnchanged()).toBe(true);
    await rm(slot, { recursive: true });

    // The live file exists but cannot be read (a directory stands in for a 403
    // or 5xx: anything that is not "absent"): the delete is refused.
    await rm(join(root, live));
    await mkdir(join(root, live));
    expect((await storage.readObject(live)).status).toBe("unreadable");
    await expect(storage.deleteObject(live)).resolves.toBe(false);
    expect(await entryUnchanged()).toBe(true);
    await rm(join(root, live), { recursive: true });
    // Absent is not unreadable: a missing file has nothing to lose.
    expect((await storage.readObject(live)).status).toBe("absent");
    await expect(storage.deleteObject(live)).resolves.toBe(true);
    void dedupeSupersededGalleys;
  });

});
