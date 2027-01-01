import { mkdtempSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { asc, eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 Set BEFORE services are imported — storage.ts reads STORAGE_DIR once, at
// module load. PIPELINE_WORK_DIR is read per call, but set here for symmetry.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-rebuild-store-"));
process.env.PIPELINE_WORK_DIR = mkdtempSync(join(tmpdir(), "harbour-rebuild-work-"));

const hasDb = await testDbAvailable();

// Committing a rebuild must rewrite the CITATIONS TABLE, not just the galleys:
// the public article page renders the table (services/journal.ts) and doi.ts
// deposits it, so a correction that touches the references otherwise leaves the
// new JATS galley disagreeing with the on-page list — the exact drift the
// rebuild exists to prevent.
//
// The ref-list below has the shape of the fixture in tests/unit/jats.test.ts,
// with invented entries, and the
// expected rows are DERIVED from the artefact on disk with parseJats, the same
// reader the importer uses, so one side of the assertion is the real file.
//
// The file also covers adding an article from its PDF, and the hand-uploaded
// full text, because both need this file's finished-build fixture.
describe.skipIf(!hasDb)("commitArticleRebuild (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let rebuild: typeof import("../../src/services/article-rebuild.js");
  let builds: typeof import("../../src/services/journal-issue-build.js");
  let pipeline: typeof import("../../src/services/pipeline-client.js");
  let storage: typeof import("../../src/services/storage.js");
  let galleys: typeof import("../../src/services/galleys.js");
  let jatsLib: typeof import("../../src/lib/jats.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000e1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    rebuild = await import("../../src/services/article-rebuild.js");
    builds = await import("../../src/services/journal-issue-build.js");
    pipeline = await import("../../src/services/pipeline-client.js");
    storage = await import("../../src/services/storage.js");
    galleys = await import("../../src/services/galleys.js");
    jatsLib = await import("../../src/lib/jats.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    // A real member row: supersede/audit store the actor's NAME, looked up here.
    await db.insert(schema.members).values({ id: admin.id, email: "editor@example.com", firstName: "Journal", lastName: "Editor" });
  });

  const TITLE = "Lighthouse lore in practice";

  // Ref-list shaped as in a production galley (see jats.test.ts).
  const NEW_JATS = `<?xml version='1.0' encoding='utf-8'?>
<article article-type="research-article" xml:lang="en" dtd-version="1.3">
<front>
<article-meta>
<title-group>
<article-title>${TITLE}</article-title>
</title-group>
</article-meta>
</front>
<body>
<sec><title>Introduction</title><p>The corrected text.</p></sec>
</body>
<back>
<ref-list>
<ref id="ref1">
<mixed-citation>Clare, J. (1996). RD Lang: A Folded Chart. London: Hodder and Stoughton.</mixed-citation>
</ref>
<ref id="ref2">
<mixed-citation>Lomax, P. (1999). Rowing Well? O.U.P.</mixed-citation>
<pub-id pub-id-type="doi">10.5555/oso/9780000000002.001.0001</pub-id>
</ref>
</ref-list>
</back>
</article>`;

  /**
   * The same article, with the front matter a real JATS file carries.
   *
   * Shaped on the pinned fixture in tests/unit/jats.test.ts —
   * `<contrib-id contrib-id-type="orcid">` holding a full URL, `<fpage>`/
   * `<lpage>` as printed page numbers, the abstract in a `<p>` — rather than on
   * whatever would be easiest to parse. NEW_JATS above carries a title and a
   * reference list only, which is all the replacement cases need.
   */
  const RICH_JATS = `<?xml version='1.0' encoding='utf-8'?>
<article article-type="research-article" xml:lang="en" dtd-version="1.3">
<front>
<article-meta>
<article-id pub-id-type="doi">10.5555/zz8test8</article-id>
<title-group>
<article-title>${TITLE}</article-title>
<subtitle>a voyage into the signal room</subtitle>
</title-group>
<contrib-group>
<contrib contrib-type="author">
<contrib-id contrib-id-type="orcid">https://orcid.org/0000-0002-1825-0097</contrib-id>
<name><surname>Rétvári</surname><given-names>Anna C.</given-names></name>
<aff>Lund University</aff>
</contrib>
<contrib contrib-type="author">
<name><surname>Rahmanian</surname><given-names>Darius</given-names></name>
</contrib>
</contrib-group>
<volume>37</volume>
<issue>2</issue>
<fpage>259</fpage>
<lpage>273</lpage>
<abstract><p>Whether the fear of fog shapes what a pilot is able to hear.</p></abstract>
</article-meta>
</front>
<body><sec><p>The text.</p></sec></body>
<back><ref-list>
<ref id="ref1"><mixed-citation>Clare, J. (1996). RD Lang: A Folded Chart.</mixed-citation></ref>
</ref-list></back>
</article>`;

  async function seedArticle() {
    const [issue] = await db
      .insert(schema.journalIssues)
      .values({ volume: 37, number: 2, title: "Existential Analysis", slug: "ea-37-2", publishedAt: new Date("2026-07-01") })
      .returning();
    const [article] = await db
      .insert(schema.journalArticles)
      .values({
        title: TITLE,
        slug: "lighthouse-lore-in-practice",
        access: "open",
        issueId: issue!.id,
        publishedAt: new Date("2026-07-01"),
        bodyHtml: "<p>The original text.</p>",
      })
      .returning();

    // The OLD reference list — what the public page shows before the rebuild.
    await db.insert(schema.citations).values([
      { articleId: article!.id, position: 0, rawText: "Old, A. (1990). A Reference The Correction Removes.", doi: null },
      { articleId: article!.id, position: 1, rawText: "Stale, B. (1991). Another One.", doi: "10.9999/stale" },
    ]);

    // Real bytes at the live galley keys — supersede refuses without them.
    for (const [format, ext, bytes, mime] of [
      ["pdf", "pdf", new TextEncoder().encode("%PDF-1.4 original\n%%EOF\n"), "application/pdf"],
      ["html", "html", new TextEncoder().encode("<p>The original text.</p>"), "text/html"],
      ["jats", "xml", new TextEncoder().encode("<article><back><ref-list/></back></article>"), "application/xml"],
    ] as const) {
      const key = `journal/${article!.id}/${format}.${ext}`;
      await storage.putObject(key, bytes, mime);
      await db.insert(schema.articleGalleys).values({ articleId: article!.id, format, fileKey: key, mime, sizeBytes: bytes.length });
    }
    return article!;
  }

  /**
   * The same article with nothing in it: no body, no galleys, no citations.
   *
   * This is what the office actually has when it adds an article — the record is
   * created from a title and filled from its PDF afterwards. It keeps the issue,
   * because that is the route that works (Journal → Issues → "Add article") and
   * because a rebuild needs the volume and number to lay out its work directory.
   */
  async function seedEmptyArticle() {
    const [issue] = await db
      .insert(schema.journalIssues)
      .values({ volume: 37, number: 2, title: "Existential Analysis", slug: "ea-37-2", publishedAt: new Date("2026-07-01") })
      .returning();
    const [article] = await db
      .insert(schema.journalArticles)
      .values({ title: TITLE, slug: "lighthouse-lore-in-practice", access: "open", issueId: issue!.id })
      .returning();
    return article!;
  }

  /** Lay the workdir out exactly as the pipeline leaves it, artefacts included. */
  async function seedFinishedBuild(articleId: string, jats: string = NEW_JATS) {
    const build = await builds.startIssueBuild(admin, { sourceFilename: "corrected.pdf", articleId });
    const dir = join(pipeline.buildWorkDir(build.id), "output", "37.2");
    await mkdir(dir, { recursive: true });

    const stem = "01-lighthouse-lore-in-practice";
    // Long enough to pass the completeness check, references heading in the tail.
    const paragraphs = Array.from({ length: 20 }, (_, i) => `<p>Corrected paragraph ${i} of the argument, restated at length so the extraction is plainly a whole article rather than a cover sheet.</p>`).join("\n");
    await writeFile(join(dir, `${stem}.post.html`), `${paragraphs}\n<h2>References</h2>\n<p>Clare, J. (1996). Lomax, P. (1999).</p>`);
    // The title only survives in raw.html — the checks read it from here.
    await writeFile(join(dir, `${stem}.raw.html`), `<h1>${TITLE}</h1>\n<p>byline</p>`);
    await writeFile(join(dir, `${stem}.galley.html`), "<p>The corrected text.</p>");
    await writeFile(join(dir, `${stem}.jats.xml`), jats);
    const pdf = await PDFDocument.create();
    pdf.addPage();
    await writeFile(join(dir, `${stem}.pdf`), await pdf.save());
    return { build, jatsPath: join(dir, `${stem}.jats.xml`) };
  }

  /** Publish as the check screen does: naming the build it showed. */
  async function commit(articleId: string, opts: Omit<Parameters<typeof rebuild.commitArticleRebuild>[2], "buildId">) {
    const live = await rebuild.liveRebuildFor(admin, articleId);
    return rebuild.commitArticleRebuild(admin, articleId, { ...opts, buildId: live!.id });
  }

  it("publishes the second upload when the first was discarded", async () => {
    const article = await seedArticle();
    const first = await seedFinishedBuild(article.id);
    await builds.discardIssueBuild(admin, first.build.id);
    const second = await seedFinishedBuild(article.id, RICH_JATS);

    expect((await rebuild.articleRebuildPlan(admin, article.id))!.buildId).toBe(second.build.id);
    await commit(article.id, { reason: "Second upload." });
    expect(await liveText(article.id, "jats")).toContain("Rahmanian");
  });

  it("publishes the second upload after the first was published", async () => {
    const article = await seedArticle();
    await seedFinishedBuild(article.id);
    await commit(article.id, { reason: "First correction." });
    await expect(rebuild.articleRebuildPlan(admin, article.id)).rejects.toThrow(/no rebuild in progress/);

    const second = await seedFinishedBuild(article.id, RICH_JATS);
    expect((await rebuild.articleRebuildPlan(admin, article.id))!.buildId).toBe(second.build.id);
    await commit(article.id, { reason: "Second correction." });
    expect(await liveText(article.id, "jats")).toContain("Rahmanian");
  });

  it("refuses to publish a PDF replaced since it was checked, and changes nothing", async () => {
    const article = await seedArticle();
    const first = await seedFinishedBuild(article.id);
    const shown = (await rebuild.articleRebuildPlan(admin, article.id))!;
    await builds.discardIssueBuild(admin, first.build.id);
    await seedFinishedBuild(article.id, RICH_JATS);

    await expect(rebuild.commitArticleRebuild(admin, article.id, { reason: "Checked.", buildId: shown.buildId })).rejects.toThrow(
      "This article's PDF was replaced while you were checking it: check it again.",
    );
    expect(await liveText(article.id, "jats")).toContain("<ref-list/>");
    expect(await bodyOf(article.id)).toBe("<p>The original text.</p>");
  });

  it("🛑 never publishes over a PDF put there since the plan was read", async () => {
    const article = await seedArticle();
    await seedFinishedBuild(article.id);
    const shown = (await rebuild.articleRebuildPlan(admin, article.id))!;
    await storage.putObject(`journal/${article.id}/pdf.pdf`, new TextEncoder().encode("%PDF-1.4 a colleague's\n%%EOF\n"), "application/pdf");

    await expect(commit(article.id, { reason: "Checked.", currentPdf: shown.currentPdf! })).rejects.toThrow("This article's PDF was replaced while you were checking it");
    expect(await liveText(article.id, "pdf")).toContain("a colleague's");
    expect(await db.select().from(schema.articleRevisions)).toHaveLength(0);
  });

  it("🛑 never publishes while another write of the PDF is in hand", async () => {
    const article = await seedArticle();
    await seedFinishedBuild(article.id);
    const { tryDatabaseSessionLock } = await import("../../src/db/client.js");
    await tryDatabaseSessionLock(`article-pdf:${article.id}`, async () => {
      await expect(commit(article.id, { reason: "Checked." })).rejects.toThrow("check it again");
    });
    expect(await liveText(article.id, "pdf")).toContain("original");
  });

  it("replaces the citations rows with what the new JATS galley says", async () => {
    const article = await seedArticle();
    const { jatsPath } = await seedFinishedBuild(article.id);

    await commit(article.id, { reason: "References corrected." });

    const rows = await db
      .select({ position: schema.citations.position, rawText: schema.citations.rawText, doi: schema.citations.doi })
      .from(schema.citations)
      .where(eq(schema.citations.articleId, article.id))
      .orderBy(asc(schema.citations.position));

    // One side of the assertion is the artefact on disk, read by the same
    // parser the importer uses — not a list retyped here.
    const expected = jatsLib.parseJats(await readFile(jatsPath, "utf8")).references;
    expect(rows).toEqual(expected.map((r) => ({ position: r.position, rawText: r.raw, doi: r.doi })));

    // And concretely, so an empty-equals-empty accident cannot pass:
    expect(rows).toHaveLength(2);
    expect(rows[0]!.rawText).toContain("Clare");
    expect(rows[1]!.doi).toBe("10.5555/oso/9780000000002.001.0001");
    expect(rows.map((r) => r.rawText).join(" ")).not.toContain("Stale");
  });

  it("keeps a reference's fields across a rebuild where its raw text is unchanged, and drops them where it changed", async () => {
    const article = await seedArticle();
    const { jatsPath } = await seedFinishedBuild(article.id);
    const fields = await import("../../src/services/journal-citation-fields.js");
    const [clare] = jatsLib.parseJats(await readFile(jatsPath, "utf8")).references;

    // Position 0 already holds the text the new JATS will carry; position 1 holds other text.
    const [row0] = await db.select().from(schema.citations).where(eq(schema.citations.articleId, article.id)).orderBy(asc(schema.citations.position));
    await db.update(schema.citations).set({ rawText: clare!.raw }).where(eq(schema.citations.id, row0!.id));
    const year = clare!.raw.indexOf("1996");
    await fields.setCitationFields(
      db,
      row0!.id,
      [{ field: "year", spanStart: year, spanEnd: year + 4, value: "1996", source: "parser", confidence: 0.9 }],
      { kind: "book", confidence: 0.8, placed: true, source: "parser", parserVersion: "t1" },
    );
    const [row1] = await db.select().from(schema.citations).where(eq(schema.citations.articleId, article.id)).orderBy(asc(schema.citations.position)).offset(1);
    await fields.setCitationFields(db, row1!.id, [{ field: "year", spanStart: row1!.rawText.indexOf("1991"), spanEnd: row1!.rawText.indexOf("1991") + 4, value: "1991", source: "parser" }], { kind: "book" });

    await commit(article.id, { reason: "References corrected." });

    const rows = await db.select().from(schema.citations).where(eq(schema.citations.articleId, article.id)).orderBy(asc(schema.citations.position));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: "book", confidence: 0.8, placed: true, source: "parser", parserVersion: "t1" });
    const kept = await db.select().from(schema.citationFields).where(eq(schema.citationFields.citationId, rows[0]!.id));
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ field: "year", value: "1996", spanStart: year, spanEnd: year + 4 });
    // The changed reference starts clean, and the old rows' fields went with them.
    expect(rows[1]).toMatchObject({ kind: null, placed: null });
    expect(await db.select().from(schema.citationFields).where(eq(schema.citationFields.citationId, rows[1]!.id))).toHaveLength(0);
    expect(await db.select().from(schema.citationFields)).toHaveLength(1);
  });

  it("refuses fields whose value is not the text at the span, and writes nothing", async () => {
    const article = await seedArticle();
    const fields = await import("../../src/services/journal-citation-fields.js");
    const [row] = await db.select().from(schema.citations).where(eq(schema.citations.articleId, article.id)).orderBy(asc(schema.citations.position));
    await expect(
      fields.setCitationFields(db, row!.id, [{ field: "year", spanStart: 0, spanEnd: 3, value: "xyz", source: "parser" }], { kind: "book" }),
    ).rejects.toThrow(/not the text at its span/);
    expect(await db.select().from(schema.citationFields)).toHaveLength(0);
    expect((await db.select().from(schema.citations).where(eq(schema.citations.id, row!.id)))[0]!.kind).toBeNull();
  });

  // ── Adding an article from its PDF ──────────────────────────────────────────
  //
  // The front matter read out of the PDF is offered for checking, and what the
  // office approves is what is written. A first publication needs no reason and
  // archives no previous version.

  it("adds an article from its PDF: writes what was approved, asks no reason, archives nothing", async () => {
    const article = await seedEmptyArticle();
    await seedFinishedBuild(article.id, RICH_JATS);

    // The office corrects the title and drops the second author.
    const { revisionId } = await commit(article.id, {
      reason: "",
      metadata: {
        title: "Lighthouse lore in practice, corrected",
        subtitle: "a voyage into the signal room",
        abstract: "Whether the fear of fog shapes what a pilot is able to hear.",
        authors: [{ name: "Anna C. Rétvári", orcid: "0000-0002-1825-0097", affiliation: "Lund University" }],
        firstPage: 259,
        lastPage: 273,
      },
    });

    const [row] = await db
      .select({
        title: schema.journalArticles.title,
        slug: schema.journalArticles.slug,
        subtitle: schema.journalArticles.subtitle,
        abstract: schema.journalArticles.abstract,
        firstPage: schema.journalArticles.firstPage,
        lastPage: schema.journalArticles.lastPage,
        doi: schema.journalArticles.doi,
      })
      .from(schema.journalArticles)
      .where(eq(schema.journalArticles.id, article.id));

    expect(row!.title).toBe("Lighthouse lore in practice, corrected");
    expect(row!.subtitle).toBe("a voyage into the signal room");
    expect(row!.abstract).toContain("fear of fog");
    expect(row!.firstPage).toBe(259);
    expect(row!.lastPage).toBe(273);

    // 🛑 THE SLUG FOLLOWS THE APPROVED TITLE, not the placeholder the record was
    // created under. Safe exactly once: a slug is a promise only once published.
    expect(row!.slug).toBe("lighthouse-lore-in-practice-corrected");

    // 🛑 NO DOI. The file carries one and it is deliberately not recorded here:
    // doi.ts mints and deposits, and a number found in a file is evidence that
    // the pipeline minted one, not an instruction to claim it.
    expect(row!.doi).toBeNull();

    // The author the office removed is not on the article; the one they kept is,
    // with the affiliation and the iD the file supplied.
    const authors = await db
      .select({ name: schema.journalAuthors.name, orcid: schema.journalAuthors.orcid, affiliation: schema.journalAuthors.affiliation })
      .from(schema.articleAuthors)
      .innerJoin(schema.journalAuthors, eq(schema.journalAuthors.id, schema.articleAuthors.authorId))
      .where(eq(schema.articleAuthors.articleId, article.id))
      .orderBy(asc(schema.articleAuthors.position));
    expect(authors).toEqual([{ name: "Anna C. Rétvári", orcid: "https://orcid.org/0000-0002-1825-0097", affiliation: "Lund University" }]);

    // There was no previous version, so there is no revision of one.
    expect(revisionId).toBeNull();
    const revisions = await db
      .select()
      .from(schema.articleRevisions)
      .where(eq(schema.articleRevisions.articleId, article.id));
    expect(revisions).toHaveLength(0);
  });

  // A FAILED add leaves no record behind: an article with no text and no way to
  // give it one.

  async function anIssue() {
    const [issue] = await db
      .insert(schema.journalIssues)
      .values({ volume: 37, number: 2, title: "Existential Analysis", slug: "ea-37-2", publishedAt: new Date("2026-07-01") })
      .returning();
    return issue!;
  }

  async function aPdf() {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    return { name: "37-2-article.pdf", bytes: new Uint8Array(await pdf.save()) };
  }

  const countArticles = async () => (await db.select({ id: schema.journalArticles.id }).from(schema.journalArticles)).length;

  it("takes the record with it when the build cannot start", async () => {
    const issue = await anIssue();
    // Configured, and unreachable: port 9 refuses at once, so `prepareBuild`
    // fails after the article row exists. The build slot is shared with
    // whole-issue builds, so "somebody is publishing an issue" gets here too.
    process.env.PIPELINE_URL = "http://127.0.0.1:9";
    process.env.PIPELINE_TOKEN = "test-token";
    try {
      await expect(rebuild.addArticleFromPdf(admin, { issueId: issue.id, file: await aPdf() })).rejects.toThrow();
      expect(await countArticles()).toBe(0);
    } finally {
      delete process.env.PIPELINE_URL;
      delete process.env.PIPELINE_TOKEN;
    }
  });

  // ── Provenance, and the override that depends on it ────────────────────────
  //
  // An uploaded full text may win over the generated one, on condition that the
  // database records which is which; otherwise the next rebuild destroys the
  // correction in silence.
  //
  // Each case asserts the BYTES IN STORAGE and `body_html`, not just the
  // provenance column: the file a reader downloads and the text a reader reads
  // must be the ones the office chose.

  /** What is actually stored for a rendition right now. */
  const liveText = async (articleId: string, format: "pdf" | "jats" | "html") => {
    const bytes = await storage.getObject(`journal/${articleId}/${format}.${format === "jats" ? "xml" : format}`);
    return bytes ? new TextDecoder().decode(bytes) : null;
  };
  const provenanceOf = async (articleId: string) =>
    Object.fromEntries(
      (await galleys.listGalleys(articleId)).map((g) => [g.format, g.provenance] as const),
    ) as Record<string, string>;
  const bodyOf = async (articleId: string) =>
    (
      await db
        .select({ bodyHtml: schema.journalArticles.bodyHtml })
        .from(schema.journalArticles)
        .where(eq(schema.journalArticles.id, articleId))
    )[0]!.bodyHtml;

  const HAND_FIXED = "<p>The <em>hand-corrected</em> text, with the table the extractor mangled.</p>";

  it("marks a hand-uploaded full text as an upload, and writes what the reader reads", async () => {
    const article = await seedArticle();

    await galleys.overrideHtmlGalley(admin, article.id, new TextEncoder().encode(HAND_FIXED));

    expect(await provenanceOf(article.id)).toEqual({ pdf: "generated", jats: "generated", html: "uploaded" });
    // 🛑 THE BODY, NOT ONLY THE RENDITION. The reader reads `body_html`; the
    // HTML galley is a download.
    expect(await bodyOf(article.id)).toContain("hand-corrected");
    expect(await liveText(article.id, "html")).toBe(HAND_FIXED);

    const html = (await galleys.listGalleys(article.id)).find((g) => g.format === "html")!;
    expect(html.provenanceAt).not.toBeNull();
  });

  it("stores the SANITISED document, so an uploaded script cannot be served back", async () => {
    const article = await seedArticle();

    await galleys.overrideHtmlGalley(
      admin,
      article.id,
      new TextEncoder().encode('<p>Real text.</p><script>alert(1)</script><p onclick="steal()">And more.</p>'),
    );

    // 🛑 THE GALLEY, NOT ONLY THE BODY. `api/journal/galley/[id]` serves an html
    // rendition INLINE as text/html from Harbour's own origin, so raw bytes on
    // disk are executable script on that origin for anyone who opens it.
    const stored = await liveText(article.id, "html");
    expect(stored).not.toContain("<script");
    expect(stored).not.toContain("onclick");
    expect(stored).toContain("Real text.");
    expect(stored).toContain("And more.");

    // And the two are the same document — the rendition a reader downloads and
    // the text the page serves must not be able to disagree.
    expect(await bodyOf(article.id)).toBe(stored);
  });

  it("refuses an upload that sanitises away to nothing, rather than emptying the article", async () => {
    const article = await seedArticle();
    const before = await bodyOf(article.id);

    await expect(
      galleys.overrideHtmlGalley(admin, article.id, new TextEncoder().encode("<script>alert(1)</script>")),
    ).rejects.toThrow(/no readable text/);

    // Nothing moved: not the body, not the rendition, not its provenance.
    expect(await bodyOf(article.id)).toBe(before);
    expect(await provenanceOf(article.id)).toEqual({ pdf: "generated", jats: "generated", html: "generated" });
  });

  it("keeps an uploaded full text when asked, and regenerates everything else", async () => {
    const article = await seedArticle();
    await galleys.overrideHtmlGalley(admin, article.id, new TextEncoder().encode(HAND_FIXED));
    await seedFinishedBuild(article.id);

    await commit(article.id, {
      reason: "New PDF from the typesetter.",
      keepUploaded: ["html"],
    });

    // The correction survives: file AND body.
    expect(await liveText(article.id, "html")).toBe(HAND_FIXED);
    expect(await bodyOf(article.id)).toContain("hand-corrected");
    expect((await provenanceOf(article.id)).html).toBe("uploaded");

    // 🛑 AND IT IS PER-RENDITION, NOT A REBUILD THAT GAVE UP: the other two
    // renditions are the pipeline's new ones.
    // The seeded JATS is an empty `<ref-list/>`; the pipeline's carries Clare
    // and Lomax. So this distinguishes "regenerated" from "left alone".
    expect(await liveText(article.id, "jats")).toContain("Clare, J. (1996)");
    expect((await liveText(article.id, "pdf"))?.startsWith("%PDF")).toBe(true);
    expect(await liveText(article.id, "pdf")).not.toContain("original");
  });

  it("still refuses a replacement with no reason", async () => {
    // An article WITH a previous version cannot be changed unrecorded.
    const article = await seedArticle();
    await seedFinishedBuild(article.id);

    await expect(commit(article.id, { reason: "  " })).rejects.toThrow(
      /Say why this article is being replaced/,
    );

    const revisions = await db
      .select()
      .from(schema.articleRevisions)
      .where(eq(schema.articleRevisions.articleId, article.id));
    expect(revisions).toHaveLength(0);
  });
});
