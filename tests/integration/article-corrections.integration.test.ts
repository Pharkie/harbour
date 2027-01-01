import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Every deposit queued is caught here: a correction must queue none.
const deposits = vi.hoisted(() => [] as unknown[]);
// How the next writes of a live PDF fail: refused outright; answered no or thrown
// after the file was taken; no answer before it lands at all; left half written;
// or answered no with the live file then unreadable.
const storing = vi.hoisted(() => ({ fail: null as null | "refused" | "answered-no" | "threw" | "late" | "half" | "unreadable" }));
vi.mock("../../src/services/storage.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/storage.js")>();
  const livePdf = (key: string) => /^journal\/[^/]+\/pdf\.pdf$/.test(key);
  const faked = <T>(real: (key: string, body: Uint8Array, type: string) => Promise<T>, no: (why: "refused" | "unclear") => T) =>
    async (key: string, body: Uint8Array, type: string): Promise<T> => {
      const fail = livePdf(key) ? storing.fail : null;
      if (fail === "refused") return no("refused");
      if (fail === "late") return no("unclear");
      const done = await real(key, fail === "half" ? body.slice(0, 10) : body, type);
      if (fail === "threw") throw new Error("reply lost");
      return fail ? no("unclear") : done;
    };
  return {
    ...actual,
    putObject: faked(actual.putObject, () => false),
    putObjectOnce: faked(actual.putObjectOnce, (why) => why),
    readObject: async (key: string) => {
      if (storing.fail === "unreadable" && livePdf(key)) throw new Error("no connection");
      return actual.readObject(key);
    },
  };
});
vi.mock("../../src/services/jobs.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/jobs.js")>()),
  enqueueDoiDeposit: async (target: unknown) => void deposits.push(target),
}));

const hasDb = await testDbAvailable();
// Before the services are imported: storage.js binds STORAGE_DIR at import.
const storageDir = mkdtempSync(join(tmpdir(), "harbour-corrections-"));
process.env.STORAGE_DIR = storageDir;
if (hasDb) await getTestDb();

/** Page numbers and the PDF, each corrected with everything else left alone. */
describe.skipIf(!hasDb)("article corrections (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let corrections: typeof import("../../src/services/article-corrections.js");
  let galleys: typeof import("../../src/services/galleys.js");
  let storage: typeof import("../../src/services/storage.js");
  let PAGES: typeof import("../../src/pages/api/journal/[id]/pages.js");
  let PDF_ROUTE: typeof import("../../src/pages/api/journal/[id]/pdf.js");
  let id: string;
  let other: string;
  let OLD: Uint8Array;
  let NEW: Uint8Array;

  const jed = { id: "00000000-0000-0000-0000-0000000000d1", role: "journal_admin" as const, roles: ["journal_admin"] as const };
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  const TITLE = "Waiting as a clinical act";

  async function pdfOf(pages: number, title = TITLE, lines = 30): Promise<Uint8Array> {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.TimesRoman);
    for (let i = 0; i < pages; i++) {
      const page = doc.addPage();
      if (i === 0) page.drawText(title, { x: 40, y: 780, size: 16, font });
      if (i === pages - 1) page.drawText("References", { x: 40, y: 780, size: 12, font });
      for (let l = 0; l < lines; l++) page.drawText("The hour asks for patience, and patience is a way of attending.", { x: 40, y: 750 - l * 20, size: 10, font });
    }
    return doc.save();
  }

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    corrections = await import("../../src/services/article-corrections.js");
    galleys = await import("../../src/services/galleys.js");
    storage = await import("../../src/services/storage.js");
    PAGES = await import("../../src/pages/api/journal/[id]/pages.js");
    PDF_ROUTE = await import("../../src/pages/api/journal/[id]/pdf.js");
    [OLD, NEW] = [await pdfOf(4), await pdfOf(5)];
  });
  afterAll(() => rmSync(storageDir, { recursive: true, force: true }));

  const row = async (articleId = id) => (await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.id, articleId)))[0]!;
  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
  const stored = async (format: string) => {
    const all = await db.select().from(schema.articleGalleys).where(eq(schema.articleGalleys.articleId, id));
    return Buffer.from((await storage.getObject(all.find((g) => g.format === format)!.fileKey))!);
  };

  beforeEach(async () => {
    await resetDb();
    deposits.length = 0;
    storing.fail = null;
    await db.insert(schema.members).values([jed, ed].map((s) => ({ id: s.id, email: `${s.role}@example.org`, firstName: "Staff", lastName: s.role })));
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 36, number: 1, slug: "ea-36-1" }).returning();
    const base = { issueId: issue!.id, publishedAt: new Date("2025-01-01T00:00:00Z"), bodyHtml: "<p>Body.</p>", doiStatus: "registered" as const };
    const made = await db
      .insert(schema.journalArticles)
      .values([
        { ...base, title: TITLE, slug: "waiting", doi: "10.1/w", firstPage: 51, lastPage: 54, tocPosition: 2 },
        { ...base, title: "Another", slug: "another", doi: "10.1/a", firstPage: 55, lastPage: 60, tocPosition: 1 },
      ])
      .returning();
    [id, other] = [made[0]!.id, made[1]!.id];
    await galleys.uploadGalley(jed, id, "html", new TextEncoder().encode("<p>Body.</p>"), "generated");
    await galleys.uploadGalley(jed, id, "jats", new TextEncoder().encode("<article/>"), "generated");
    await galleys.uploadGalley(jed, id, "pdf", OLD, "generated");
  });

  it("🛑 changes the pages alone, marks the DOI stale and deposits nothing", async () => {
    const [was, wasOther] = [await row(), await row(other)];
    const done = await corrections.setArticlePages(jed, id, { firstPage: 51, lastPage: 55 });
    expect(done).toMatchObject({ changed: true, before: { firstPage: 51, lastPage: 54 }, doiStatus: "stale" });
    const { updatedAt: _a, ...now } = (await row()) as Record<string, unknown>;
    const { updatedAt: _b, ...before } = was as Record<string, unknown>;
    expect(now).toEqual({ ...before, lastPage: 55, doiStatus: "stale" });
    expect(await row(other)).toEqual(wasOther);
    expect((await stored("pdf")).equals(Buffer.from(OLD))).toBe(true);
    expect(deposits).toEqual([]);
    expect((await audits("journal.article.pages_changed"))[0]).toMatchObject({ subjectLabel: TITLE, detail: { from: "51-54", to: "51-55" } });
  });

  it("leaves the status of a DOI Crossref never had, and a save of the same pages writes nothing", async () => {
    await db.update(schema.journalArticles).set({ doiStatus: "assigned" }).where(eq(schema.journalArticles.id, id));
    expect((await corrections.setArticlePages(jed, id, { firstPage: 51, lastPage: 54 })).changed).toBe(false);
    expect(await audits("journal.article.pages_changed")).toHaveLength(0);
    await corrections.setArticlePages(jed, id, { firstPage: null, lastPage: null });
    expect(await row()).toMatchObject({ firstPage: null, lastPage: null, doiStatus: "assigned" });
  });

  it("refuses a bad range, and one the article no longer holds", async () => {
    for (const [first, last] of [[54, 51], [0, 5], [-1, 5], [1.5, 5], ["51a", 54], [51, null], [null, 54], [51, 100_000]] as const) {
      await expect(corrections.setArticlePages(jed, id, { firstPage: first as number, lastPage: last as number }), `${first}-${last}`).rejects.toMatchObject({ code: "invalid" });
    }
    await expect(corrections.setArticlePages(jed, id, { firstPage: 1, lastPage: 2 }, { expected: { firstPage: 9, lastPage: 10 } })).rejects.toThrow("changed since");
    expect(await row()).toMatchObject({ firstPage: 51, lastPage: 54, doiStatus: "registered" });
  });

  it("🛑 replaces the PDF alone, keeps the previous one, and leaves the DOI as it is", async () => {
    const was = await row();
    const plan = await corrections.articlePdfPlan(jed, id, NEW);
    expect(plan).toMatchObject({ same: false, pageCount: 5, checks: [], refusals: [] });
    expect(await db.select().from(schema.articleRevisions)).toHaveLength(0);

    const { revisionId } = await corrections.replaceArticlePdf(jed, id, NEW, { reason: "The last page was missing", provenance: "uploaded" });
    expect((await stored("pdf")).equals(Buffer.from(NEW))).toBe(true);
    expect((await stored("html")).toString()).toBe("<p>Body.</p>");
    expect((await stored("jats")).toString()).toBe("<article/>");
    expect(await row()).toMatchObject({ bodyHtml: was.bodyHtml, firstPage: 51, lastPage: 54, doiStatus: "registered" });
    expect(deposits).toEqual([]);
    const { getRevisionGalley } = await import("../../src/services/article-revisions.js");
    expect(Buffer.from((await getRevisionGalley(jed, revisionId, "pdf"))!.bytes).equals(Buffer.from(OLD))).toBe(true);
    expect((await audits("journal.article.pdf_replaced"))[0]!.detail).toMatchObject({ reason: "The last page was missing" });
    expect(await audits("journal.article.superseded")).toHaveLength(0);
  });

  it("refuses a file that is no PDF, holds no text, or is the one already there, and warns of another article's", async () => {
    const replace = (bytes: Uint8Array, reason = "r") => corrections.replaceArticlePdf(jed, id, bytes, { reason, provenance: "uploaded" });
    await expect(replace(new TextEncoder().encode("not a pdf"))).rejects.toThrow("could not be opened");
    await expect(replace(await pdfOf(4, TITLE, 0))).rejects.toThrow("too little for an article");
    await expect(replace(OLD)).rejects.toThrow("already");
    await expect(replace(NEW, "  ")).rejects.toThrow("Say why");
    const wrong = await corrections.articlePdfPlan(jed, id, await pdfOf(9, "Something else"));
    expect(wrong.checks.map((c) => c.message).join(" ")).toMatch(/not on this PDF's first two pages.*9 pages/);
    await expect(corrections.articlePdfPlan(jed, other, NEW)).rejects.toThrow("no PDF to replace");
    expect((await stored("pdf")).equals(Buffer.from(OLD))).toBe(true);
    expect(await db.select().from(schema.articleRevisions)).toHaveLength(0);
  });

  it("🛑 keeps one of two replacements made at once, and refuses the other", async () => {
    const third = await pdfOf(6);
    // Both over the file that was there when they were chosen, however they interleave.
    const checked = (await corrections.articlePdfPlan(jed, id, NEW.slice())).current!;
    const both = await Promise.allSettled([NEW, third].map((bytes) => corrections.replaceArticlePdf(jed, id, bytes.slice(), { reason: "r", provenance: "uploaded", expected: checked })));
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.message).toBe("The PDF has changed since.");
    expect(await db.select().from(schema.articleRevisions)).toHaveLength(1);
    expect((await stored("pdf")).equals(Buffer.from(both[0]!.status === "fulfilled" ? NEW : third))).toBe(true);

    const { current } = await corrections.articlePdfPlan(jed, id, OLD);
    await corrections.replaceArticlePdf(jed, id, await pdfOf(7), { reason: "r", provenance: "uploaded" });
    await expect(corrections.replaceArticlePdf(jed, id, OLD, { reason: "r", provenance: "uploaded", expected: current! })).rejects.toThrow("changed since");
  });

  it("🛑 records nothing when the new PDF can't be stored", async () => {
    storing.fail = "refused";
    await expect(corrections.replaceArticlePdf(jed, id, NEW, { reason: "r", provenance: "uploaded" })).rejects.toThrow("could not be stored");
    expect(await db.select().from(schema.articleRevisions)).toHaveLength(0);
    expect(await audits("journal.article.pdf_replaced")).toHaveLength(0);
    expect((await stored("pdf")).equals(Buffer.from(OLD))).toBe(true);
  });

  const galleySize = async () => (await db.select().from(schema.articleGalleys).where(eq(schema.articleGalleys.format, "pdf")))[0]!.sizeBytes;

  it.each(["answered-no", "threw"] as const)("🛑 finishes a replacement storage took but %s", async (fail) => {
    storing.fail = fail;
    const { revisionId } = await corrections.replaceArticlePdf(jed, id, NEW, { reason: "r", provenance: "uploaded" });
    expect((await stored("pdf")).equals(Buffer.from(NEW))).toBe(true);
    expect(await galleySize()).toBe(NEW.length);
    expect(await audits("journal.article.pdf_replaced")).toHaveLength(1);
    const { getRevisionGalley } = await import("../../src/services/article-revisions.js");
    expect(Buffer.from((await getRevisionGalley(jed, revisionId, "pdf"))!.bytes).equals(Buffer.from(OLD))).toBe(true);
  });

  it("🛑 keeps the previous version where the live file is neither old nor new", async () => {
    storing.fail = "half";
    await expect(corrections.replaceArticlePdf(jed, id, NEW, { reason: "r", provenance: "uploaded" })).rejects.toThrow("may not have been stored");
    const [kept] = await db.select().from(schema.articleRevisions);
    const { getRevisionGalley } = await import("../../src/services/article-revisions.js");
    expect(Buffer.from((await getRevisionGalley(jed, kept!.id, "pdf"))!.bytes).equals(Buffer.from(OLD))).toBe(true);
    expect(await audits("journal.article.pdf_unconfirmed")).toHaveLength(1);
    expect(await audits("journal.article.pdf_replaced")).toHaveLength(0);
  });

  it("🛑 keeps the old PDF where the new one lands after the live file was read again", async () => {
    storing.fail = "late";
    await expect(corrections.replaceArticlePdf(jed, id, NEW.slice(), { reason: "r", provenance: "uploaded" })).rejects.toThrow("may not have been stored");
    storing.fail = null;
    await storage.putObject(`journal/${id}/pdf.pdf`, NEW, "application/pdf");
    const kept = await db.select().from(schema.articleRevisions);
    expect(kept).toHaveLength(1);
    const { getRevisionGalley } = await import("../../src/services/article-revisions.js");
    expect(Buffer.from((await getRevisionGalley(jed, kept[0]!.id, "pdf"))!.bytes).equals(Buffer.from(OLD))).toBe(true);
  });

  it("🛑 still records the try where looking at the live file throws", async () => {
    storing.fail = "unreadable";
    await expect(corrections.replaceArticlePdf(jed, id, NEW.slice(), { reason: "r", provenance: "uploaded" })).rejects.toThrow("may not have been stored");
    expect(await db.select().from(schema.articleRevisions)).toHaveLength(1);
    expect(await audits("journal.article.pdf_unconfirmed")).toHaveLength(1);
  });

  it("says whether the article can be on the public journal site", async () => {
    expect((await corrections.setArticlePages(jed, id, { firstPage: 51, lastPage: 55 })).published).toBe(true);
    await db.update(schema.journalArticles).set({ publishedAt: null }).where(eq(schema.journalArticles.id, id));
    expect((await corrections.setArticlePages(jed, id, { firstPage: 51, lastPage: 56 })).published).toBe(false);
    expect((await corrections.replaceArticlePdf(jed, id, NEW.slice(), { reason: "r", provenance: "uploaded" })).published).toBe(false);
  });

  it("🛑 replaces twelve articles' PDFs at once without running out of connections", async () => {
    const made = await db
      .insert(schema.journalArticles)
      .values(Array.from({ length: 12 }, (_, i) => ({ title: TITLE, slug: `many-${i}` })))
      .returning();
    for (const a of made) await galleys.uploadGalley(jed, a.id, "pdf", OLD, "generated");
    const done = await Promise.all(made.map((a) => corrections.replaceArticlePdf(jed, a.id, NEW.slice(), { reason: "r", provenance: "uploaded" })));
    expect(done).toHaveLength(12);
  }, 30_000);

  it("refuses a PDF too long, too wordy or password-protected, saying which", async () => {
    const check = (bytes: Uint8Array) => corrections.articlePdfPlan(jed, id, bytes);
    await expect(check(await pdfOf(401, TITLE, 0))).rejects.toThrow("too long to be one article");
    const wordy = await PDFDocument.create();
    const page = wordy.addPage();
    // Short lines on the page: text drawn off it is not read out at all.
    for (let l = 0; l < 2_000; l++) page.drawText("a".repeat(900), { x: 40, y: 750 - (l % 700), size: 1 });
    await expect(check(await wordy.save())).rejects.toThrow("too much text");
    const plain = Buffer.from(await (await PDFDocument.load(NEW)).save({ useObjectStreams: false })).toString("latin1");
    const locked = Buffer.from(plain.replace("trailer\n<<", "trailer\n<<\n/Encrypt 1 0 R"), "latin1");
    await expect(check(locked)).rejects.toThrow("password-protected");
  });

  it("🛑 changes no pages on an empty or unreadable body, or from a screen showing older ones", async () => {
    const put = (body?: string) => PAGES.PUT({ params: { id }, locals: { actor: jed }, request: new Request("http://localhost/x", { method: "PUT", body }) } as never);
    for (const body of [undefined, "", "not json", "{}", '{"firstPage":"1","lastPage":"2"}']) expect((await put(body)).status, String(body)).toBe(400);
    const stale = await put(JSON.stringify({ firstPage: "1", lastPage: "2", expected: { firstPage: 40, lastPage: 44 } }));
    expect(await stale.json()).toMatchObject({ error: "The page numbers have changed since." });
    expect(await row()).toMatchObject({ firstPage: 51, lastPage: 54 });
  });

  describe("a reference's kind", () => {
    const RAW = "Rowe, H. (1993). The Tides of Care. In Smith, J. Harbour Papers. London: Quay.";
    const BARE = "An entry nobody could read";
    let ref: string;
    let bare: string;
    const field = (name: string, value: string, styled: string | null) => ({ field: name, ordinal: 0, spanStart: RAW.indexOf(value), spanEnd: RAW.indexOf(value) + value.length, value, styled, source: "parser", confidence: 1 });
    const html = async (rid = ref) => (await (await import("../../src/services/journal-citation-fields.js")).readReferences(db, id)).find((r) => r.id === rid)!.html;
    const held = async (rid = ref) => (await db.select().from(schema.citations).where(eq(schema.citations.id, rid)))[0]!;
    const styledTitle = async () => (await db.select().from(schema.citationFields).where(eq(schema.citationFields.citationId, ref))).find((f) => f.field === "title")!.styled;
    const AS_CHAPTER = "Rowe, H. (1993). ‘The tides of care’. In Smith, J. <cite>Harbour Papers</cite>. London: Quay.";

    beforeEach(async () => {
      const made = await db
        .insert(schema.citations)
        .values([
          { articleId: id, position: 0, rawText: RAW, kind: "chapter", placed: true, source: "parser", confidence: 1 },
          { articleId: id, position: 1, rawText: BARE },
        ])
        .returning();
      [ref, bare] = [made[0]!.id, made[1]!.id];
      await db.insert(schema.citationFields).values([field("title", "The Tides of Care", "The tides of care"), field("container", "Harbour Papers", null)].map((f) => ({ ...f, citationId: ref })));
      expect(await html()).toBe(AS_CHAPTER);
    });

    it("🛑 moves the italics and quotes, drops the other kind's capitals, marks the DOI stale and deposits nothing", async () => {
      const done = await corrections.setReferenceKind(jed, id, ref, "book", { expected: "chapter" });
      expect(done).toMatchObject({ before: "chapter", after: "book", changed: true, reshown: true, doiStatus: "stale" });
      expect(await html()).toBe("Rowe, H. (1993). <cite>The Tides of Care</cite>. In Smith, J. Harbour Papers. London: Quay.");
      expect(await held()).toMatchObject({ rawText: RAW, kind: "book", source: "person", placed: true });
      expect(await styledTitle()).toBeNull();
      expect((await row()).doiStatus).toBe("stale");
      expect(deposits).toEqual([]);
      expect((await audits("journal.article.reference_kind_changed"))[0]).toMatchObject({ subjectLabel: TITLE, detail: { reference: 1, from: "Chapter", to: "Book" } });
    });

    it("keeps the capitals between two kinds shown alike, and the DOI's status where Crossref would be told the same", async () => {
      await corrections.setReferenceKind(jed, id, ref, "article");
      expect(await html()).toBe(AS_CHAPTER);
      expect((await row()).doiStatus).toBe("stale"); // a journal's title, no longer a volume's
      await db.update(schema.journalArticles).set({ doiStatus: "registered" }).where(eq(schema.journalArticles.id, id));
      expect((await corrections.setReferenceKind(jed, id, ref, "magazine_article")).doiStatus).toBe("registered");
    });

    it("gives a reference with no fields its kind, and shows and deposits it as typed", async () => {
      const done = await corrections.setReferenceKind(jed, id, bare, "book", { expected: null });
      expect(done).toMatchObject({ changed: true, reshown: false, doiStatus: "registered" });
      expect(await html(bare)).toBe(BARE);
    });

    it("🛑 refuses an unknown kind, another article's reference, and a screen showing an older kind", async () => {
      for (const kind of ["novel", "", null, undefined]) await expect(corrections.setReferenceKind(jed, id, ref, kind)).rejects.toThrow(/one of book/);
      await expect(corrections.setReferenceKind(jed, other, ref, "book")).rejects.toThrow(/changed since/);
      await expect(corrections.setReferenceKind(jed, id, ref, "book", { expected: "thesis" })).rejects.toThrow(/changed since/);
      await expect(corrections.setReferenceKind(ed, id, ref, "book")).rejects.toThrow();
      expect(await held()).toMatchObject({ kind: "chapter", source: "parser" });
      expect((await corrections.setReferenceKind(jed, id, ref, "chapter")).changed).toBe(false);
      expect(await audits("journal.article.reference_kind_changed")).toHaveLength(0);
    });

    it("🛑 keeps one of two changes made at once, and a kind set while the references are being replaced", async () => {
      const both = await Promise.allSettled([corrections.setReferenceKind(jed, id, ref, "book", { expected: "chapter" }), corrections.setReferenceKind(jed, id, ref, "thesis", { expected: "chapter" })]);
      expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const { replaceArticleCitations } = await import("../../src/services/journal-citation-fields.js");
      const [set] = await Promise.allSettled([
        corrections.setReferenceKind(jed, id, ref, "film"),
        replaceArticleCitations(db, id, [{ position: 0, raw: RAW, doi: null }]),
      ]);
      const [kept] = await db.select().from(schema.citations).where(eq(schema.citations.articleId, id));
      expect(kept!.kind === "film").toBe(set.status === "fulfilled");
    });

    it("saves at the route, which reads back with the article", async () => {
      const ROUTE = await import("../../src/pages/api/journal/[id]/reference-kind.js");
      const put = (body: unknown, actor: unknown = jed) =>
        ROUTE.PUT({ params: { id }, locals: { actor }, request: new Request("http://localhost/x", { method: "PUT", body: JSON.stringify(body) }) } as never) as Promise<Response>;
      expect((await put({})).status).toBe(400);
      expect((await put({ referenceId: ref, kind: "book" })).status).toBe(400);
      expect((await put({ referenceId: ref, kind: "book", expected: "chapter" }, ed)).status).toBe(403);
      const res = await put({ referenceId: ref, kind: "book", expected: "chapter" });
      expect(await res.json()).toMatchObject({ reference: { id: ref, kind: "book" }, doiStatus: "stale", oldOnJournalSite: true });
      const { getArticleForAdmin } = await import("../../src/services/journal.js");
      expect((await getArticleForAdmin(jed, id))!.references.map((r) => r.kind)).toEqual(["book", null]);
    });
  });

  it("refuses both to staff without the Journal, at the route", async () => {
    const form = new FormData();
    form.append("pdf", new File([NEW as Uint8Array<ArrayBuffer>], "a.pdf"));
    form.append("reason", "r");
    const ctx = (actor: unknown, init: RequestInit) => ({ params: { id }, locals: { actor }, request: new Request("http://localhost/x", init) }) as never;
    const pages = (actor: unknown) => PAGES.PUT(ctx(actor, { method: "PUT", body: JSON.stringify({ firstPage: "51", lastPage: "56", expected: { firstPage: 51, lastPage: 54 } }) }));
    const pdf = (actor: unknown) => PDF_ROUTE.POST(ctx(actor, { method: "POST", body: form }));
    for (const call of [pages, pdf]) {
      expect((await call(ed)).status).toBe(403);
      expect((await call(null)).status).toBe(403);
    }
    expect(await row()).toMatchObject({ lastPage: 54 });
    expect((await pages(jed)).status).toBe(200);
    expect((await pdf(jed)).status).toBe(200);
    expect(await row()).toMatchObject({ lastPage: 56 });
    expect(deposits).toEqual([]);
  });
});
