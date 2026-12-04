import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 Set BEFORE services/storage.ts is imported: it reads STORAGE_DIR at module
// load, so a later assignment would be ignored and every galley would land in
// /data/uploads (or fail).
const storageDir = mkdtempSync(join(tmpdir(), "harbour-storage-"));
process.env.STORAGE_DIR = storageDir;

// Publishing an issue into Harbour from the pipeline's folder.
//
// 🛑 THE FIXTURE IS THE REAL SHAPE of a pipeline folder (`output/37.2/`):
// `NN-slug.jats.xml`, `NN-slug.pdf`, `NN-slug.galley.html`, `toc.json`, plus the
// two intermediates (`.raw.html`, `.post.html`) that must NOT be ingested and
// the `doi_matches.json` that must be ignored. Those decoy files are in the
// fixture on purpose: an importer that grabbed "the html file" would store a
// debug artefact as the published galley, and nothing downstream would look
// wrong.

describe.skipIf(!hasDb)("journal issue import (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal-import.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };
  const dirs: string[] = [storageDir];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  const jats = (opts: { title: string; doi?: string; surname: string; given: string; orcid?: string; fpage?: number; keywords?: string[]; refs?: string[] }): string => `<?xml version='1.0' encoding='utf-8'?>
<article article-type="research-article" xml:lang="en" dtd-version="1.3">
<front><article-meta>
${opts.doi ? `<article-id pub-id-type="doi">${opts.doi}</article-id>` : ""}
<title-group><article-title>${opts.title}</article-title></title-group>
<contrib-group><contrib contrib-type="author">
${opts.orcid ? `<contrib-id contrib-id-type="orcid">https://orcid.org/${opts.orcid}</contrib-id>` : ""}
<name><surname>${opts.surname}</surname><given-names>${opts.given}</given-names></name>
</contrib></contrib-group>
<pub-date date-type="pub" iso-8601-date="2026-07-01"><year>2026</year></pub-date>
<volume>37</volume><issue>2</issue>
${opts.fpage ? `<fpage>${opts.fpage}</fpage><lpage>${opts.fpage + 10}</lpage>` : ""}
<abstract><p>An abstract.</p></abstract>
${opts.keywords ? `<kwd-group kwd-group-type="author">${opts.keywords.map((k) => `<kwd>${k}</kwd>`).join("")}</kwd-group>` : ""}
</article-meta></front>
<back><ref-list>${(opts.refs ?? []).map((r, i) => `<ref id="ref${i}"><mixed-citation>${r}</mixed-citation></ref>`).join("")}</ref-list></back>
</article>`;

  /** A folder shaped exactly like what the pipeline writes. */
  const makeIssueFolder = (): string => {
    const root = mkdtempSync(join(tmpdir(), "harbour-issue-"));
    dirs.push(root);
    const dir = join(root, "37.2");
    mkdirSync(dir);

    writeFileSync(
      join(dir, "toc.json"),
      JSON.stringify({
        volume: 37,
        issue: 2,
        date: "July 2026",
        articles: [
          { title: "Editorial", authors: "Simon du Preez", section: "Editorial", journal_page_start: 236 },
          { title: "Eschatology and the Überwelt", authors: "Anna C. Rédei", section: "Articles", journal_page_start: 259, keywords: ["eschatology"] },
        ],
      }),
    );

    writeFileSync(join(dir, "01-editorial.jats.xml"), jats({ title: "Editorial", doi: "10.5555/aaa", surname: "du Preez", given: "Simon", fpage: 236 }));
    writeFileSync(join(dir, "01-editorial.pdf"), "%PDF-1.7 editorial");
    writeFileSync(join(dir, "01-editorial.galley.html"), "<h1>Editorial</h1><p>The real galley.</p>");
    // 🛑 Decoys. Working state, not publishable renditions.
    writeFileSync(join(dir, "01-editorial.raw.html"), "<p>RAW INTERMEDIATE — must not be stored</p>");
    writeFileSync(join(dir, "01-editorial.post.html"), "<p>POST INTERMEDIATE — must not be stored</p>");

    writeFileSync(
      join(dir, "02-eschatology-and-the-uberwelt.jats.xml"),
      jats({ title: "Eschatology and the Überwelt", doi: "10.5555/bbb", surname: "Rédei", given: "Anna C.", orcid: "0000-0003-4246-3153", fpage: 259, keywords: ["Existential psychotherapy", "eschatology"], refs: ["Clay, J. (1996). RD Laing."] }),
    );
    writeFileSync(join(dir, "02-eschatology-and-the-uberwelt.pdf"), "%PDF-1.7 eschatology");
    writeFileSync(join(dir, "02-eschatology-and-the-uberwelt.galley.html"), "<p>Body with <script>alert(1)</script> in it.</p>");
    writeFileSync(join(dir, "doi_matches.json"), "{}");
    writeFileSync(join(dir, "cover.jpg"), "\xff\xd8\xff fake jpeg");
    return dir;
  };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal-import.js");
    schema = await import("../../src/db/schema/index.js");
  });

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "imp@example.com", firstName: "Im", lastName: "Port" });
    await db.insert(schema.appSettings).values({
      societyName: "Example Society",
      charityNo: "1234567",
      address: "London",
      contactEmail: "info@example.org",
      journalDefaultAccess: "paywall",
      emailFromName: "Example Society",
      emailFromEmail: "no-reply@example.org",
    });
  });

  it("ignores the pipeline's intermediates and its JSON side-files", async () => {
    const plan = await svc.readIssueFolder(makeIssueFolder());
    const editorial = plan.articles[0]!;
    expect(Object.keys(editorial.files).sort()).toEqual(["html", "jats", "pdf"]);
    expect(editorial.files.html).toMatch(/01-editorial\.galley\.html$/);
    expect(editorial.files.html).not.toMatch(/raw|post/);
  });

  it("publishes the issue: articles, galleys, bylines, references, cover", async () => {
    const plan = await svc.readIssueFolder(makeIssueFolder());
    const result = await svc.importIssue(admin, plan, { editors: "Simon du Preez, Martin Ayres" });

    expect(result.created).toBe(true);
    expect(result.articlesWritten).toBe(2);
    expect(result.galleysWritten).toBe(6);
    expect(result.citationsWritten).toBe(1);

    const [issue] = await db.select().from(schema.journalIssues);
    expect(issue!.slug).toBe("vol-37-no-2");
    expect(issue!.editors).toBe("Simon du Preez, Martin Ayres");
    expect(issue!.coverImageKey).toBeTruthy();
    // sourceRef is what makes a re-run an update rather than a duplicate.
    expect(issue!.sourceRef).toBe("pipeline:37.2");

    const articles = await db.select().from(schema.journalArticles);
    expect(articles.map((a) => a.title).sort()).toEqual(["Editorial", "Eschatology and the Überwelt"]);
    // 🛑 A DOI found in the JATS is ASSIGNED, never registered: nothing has been
    // deposited, and a `registered` row is left out of the Crossref bulk URL
    // update, which cannot be fixed after the fact.
    expect(articles.every((r) => r.doi && r.doiStatus === "assigned")).toBe(true);

    const audit = await db.select().from(schema.auditLog);
    expect(audit.find((a) => a.action === "journal.issue_imported")?.subjectLabel).toBe("Vol. 37 No. 2");
  });

  it("applies the Society's real access convention, not a guess", async () => {
    // Editorial and Book Reviews open; Articles paywalled.
    const result = await svc.importIssue(admin, await svc.readIssueFolder(makeIssueFolder()), {});
    expect(result.articlesWritten).toBe(2);
    const rows = await db.select().from(schema.journalArticles);
    const bySlugish = new Map(rows.map((r) => [r.title, r.access]));
    expect(bySlugish.get("Editorial")).toBe("open");
    expect(bySlugish.get("Eschatology and the Überwelt")).toBe("paywall");
  });

  it("stores each article's page range and keywords from its JATS", async () => {
    await svc.importIssue(admin, await svc.readIssueFolder(makeIssueFolder()), {});
    const rows = new Map((await db.select().from(schema.journalArticles)).map((r) => [r.title, r]));
    const essay = rows.get("Eschatology and the Überwelt")!;
    expect([essay.firstPage, essay.lastPage]).toEqual([259, 269]);
    expect(essay.keywords).toEqual(["Existential psychotherapy", "eschatology"]);
    // No <kwd-group> is null, not an empty list.
    expect(rows.get("Editorial")!.keywords).toBeNull();
  });

  it("sanitises the galley HTML on the way in", async () => {
    await svc.importIssue(admin, await svc.readIssueFolder(makeIssueFolder()), {});
    const [article] = await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.title, "Eschatology and the Überwelt"));
    expect(article!.bodyHtml).toContain("Body with");
    // The column is rendered with set:html.
    expect(article!.bodyHtml).not.toContain("<script");
  });

  it("🛑 a re-run updates in place, and keeps a hand-set access", async () => {
    // Re-importing is the ordinary way to correct a galley, and `access` is
    // derived from the SECTION, so re-applying the rule on the update branch
    // would revert whatever the office chose in the editor since. The direction
    // that matters is the leak: a piece deliberately paywalled going back to open.
    const dir = makeIssueFolder();
    await svc.importIssue(admin, await svc.readIssueFolder(dir), {});

    // Override BOTH directions, so the test fails whichever way the reset goes.
    await db.update(schema.journalArticles).set({ access: "paywall" }).where(eq(schema.journalArticles.title, "Editorial"));
    await db.update(schema.journalArticles).set({ access: "open" }).where(eq(schema.journalArticles.title, "Eschatology and the Überwelt"));

    await svc.importIssue(admin, await svc.readIssueFolder(dir), {});

    // In place: not a second issue, not two galleys per rendition, not two
    // copies of every reference.
    expect(await db.select().from(schema.journalIssues)).toHaveLength(1);
    expect(await db.select().from(schema.articleGalleys)).toHaveLength(6);
    expect(await db.select().from(schema.citations)).toHaveLength(1);
    const after = new Map((await db.select().from(schema.journalArticles)).map((r) => [r.title, r.access]));
    expect(after.get("Editorial")).toBe("paywall");
    expect(after.get("Eschatology and the Überwelt")).toBe("open");
  });

  it("🛑 refuses an issue that is already in Harbour under another source", async () => {
    // The back catalogue is keyed ojs:sub:<id>, which this importer cannot know.
    // Without this guard it would create a second copy of every article in the
    // issue, with new slugs and the old ones still live.
    await db.insert(schema.journalIssues).values({ sourceRef: "ojs:issue:477", slug: "vol-37-no-2-ojs", volume: 37, number: 2 });
    const plan = await svc.readIssueFolder(makeIssueFolder());
    await expect(svc.importIssue(admin, plan, {})).rejects.toThrow(/already in Harbour/i);
    // …and says where it came from, so the reader knows what they are looking at.
    await expect(svc.importIssue(admin, plan, {})).rejects.toThrow(/ojs:issue:477/);
    // The escape hatch exists, and is explicit.
    await expect(svc.importIssue(admin, plan, { adopt: true })).resolves.toBeTruthy();
  });

});
