import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { makeZip } from "../../src/lib/zip.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { parseCsv } from "./zip-read.js";

const hasDb = await testDbAvailable();

// The journal export (docs/journal-export.md), against a real database and the
// real `unzip`.
//
// WHAT THIS GUARDS, in order of how expensive the failure is:
//
// 1. **A galley missing from the manifest is a file nobody knows to copy.** The
//    manifest is the only thing joining this zip to the 626 MB of bytes it does
//    not contain, so every galley row must appear in it exactly once — not
//    once-ish, and not twice under two names.
// 2. **A path in the manifest that the export script would not write is a lie.**
//    Both come from buildArchivePlan(), and this asserts they agree by checking
//    the manifest against lib/journal-archive.ts's own rendering.
// 3. **An undocumented column is a column somebody has to guess at.** Every
//    header of every shipped file must appear in the generated data dictionary,
//    in order.
// 4. **An archive macOS cannot open is not an off-ramp.** The bytes go through
//    the system `unzip`, the same implementation a successor will use.

const haveUnzip = (() => {
  try {
    execFileSync("unzip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasDb)("journal export (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal-export.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let archive: typeof import("../../src/lib/journal-archive.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000f1", role: "superadmin" as const };
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  // Ids fixed so the fixtures can reference each other without round-tripping.
  const issueId = "11111111-1111-1111-1111-111111111111";
  const sectionEditorial = "22222222-2222-2222-2222-222222222221";
  const sectionArticles = "22222222-2222-2222-2222-222222222222";
  const artEditorial = "33333333-3333-3333-3333-333333333331";
  const artAccent = "33333333-3333-3333-3333-333333333332";
  const artDraft = "33333333-3333-3333-3333-333333333333";
  const authorAccent = "44444444-4444-4444-4444-444444444441";
  const authorSecond = "44444444-4444-4444-4444-444444444442";

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal-export.js");
    schema = await import("../../src/db/schema/index.js");
    archive = await import("../../src/lib/journal-archive.js");
  });

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "ex@example.com", firstName: "Ex", lastName: "Port" });
    await db.insert(schema.appSettings).values({
      societyName: "Example Society",
      charityNo: "1234567",
      address: "London",
      contactEmail: "info@example.org",
      journalDefaultAccess: "paywall",
      emailFromName: "Example Society",
      emailFromEmail: "no-reply@example.org",
    });
    await db.insert(schema.journalSections).values([
      { id: sectionEditorial, title: "Editorial", position: 0 },
      { id: sectionArticles, title: "Articles", position: 1 },
    ]);
    await db.insert(schema.journalIssues).values({
      id: issueId,
      slug: "vol-37-no-2",
      volume: 37,
      number: 2,
      title: "Existential Analysis",
      editors: "Simon du Preez, Martin Ayres",
      doi: "10.5555/issue-37-2",
      doiStatus: "registered",
      publishedAt: new Date("2026-07-01T00:00:00Z"),
      coverImageKey: `journal/issues/${issueId}/cover.jpg`,
      pdfFileKey: `journal/issues/${issueId}/issue.pdf`,
    });

    // 🛑 The accented case is REAL: an author name and a title of the kind the
    // corpus actually holds. macOS's unzip cannot extract a non-ASCII entry, so
    // this fixture is the one that would fail if transliteration regressed.
    await db.insert(schema.journalArticles).values([
      {
        id: artEditorial,
        issueId,
        sectionId: sectionEditorial,
        title: "Editorial",
        slug: "editorial-372",
        doi: "10.5555/a1",
        doiStatus: "registered",
        access: "open",
        publishedAt: new Date("2026-07-01T00:00:00Z"),
        createdAt: new Date("2026-07-01T10:00:00Z"),
      },
      {
        id: artAccent,
        issueId,
        sectionId: sectionArticles,
        title: "Eschatology and Existential Psychotherapy: An inquiry into the Überwelt",
        abstract: "Notions as hope, death and Überwelt are at the centre of the inquiry.",
        keywords: ["Existential psychotherapy", "eschatology, Christian"],
        slug: "eschatology",
        doi: "10.5555/a2",
        doiStatus: "registered",
        access: "paywall",
        publishedAt: new Date("2026-07-01T00:00:00Z"),
        createdAt: new Date("2026-07-01T10:01:00Z"),
      },
      {
        // A draft sitting in a published issue. It must not renumber the two
        // published articles around it — see the tocOrder comment in the service.
        id: artDraft,
        issueId,
        sectionId: sectionEditorial,
        title: "Not published yet",
        slug: "draft",
        access: "paywall",
        publishedAt: null,
        createdAt: new Date("2026-07-01T09:00:00Z"),
      },
    ]);
    await db.insert(schema.journalAuthors).values([
      { id: authorAccent, name: "Anna C. Rédei", affiliation: "Lund University", orcid: "0000-0002-1825-0097", orcidAuthenticated: false },
      { id: authorSecond, name: "Ó Súilleabháin", orcidAuthenticated: true },
    ]);
    await db.insert(schema.articleAuthors).values([
      { articleId: artAccent, authorId: authorAccent, position: 0 },
      { articleId: artAccent, authorId: authorSecond, position: 1 },
      { articleId: artEditorial, authorId: authorAccent, position: 0 },
    ]);
    await db.insert(schema.articleGalleys).values([
      { articleId: artEditorial, format: "pdf", fileKey: `journal/${artEditorial}/pdf.pdf`, mime: "application/pdf", sizeBytes: 1000 },
      { articleId: artEditorial, format: "jats", fileKey: `journal/${artEditorial}/jats.xml`, mime: "text/xml", sizeBytes: 200 },
      { articleId: artAccent, format: "pdf", fileKey: `journal/${artAccent}/pdf.pdf`, mime: "application/pdf", sizeBytes: 3000 },
      { articleId: artAccent, format: "jats", fileKey: `journal/${artAccent}/jats.xml`, mime: "text/xml", sizeBytes: 400 },
      { articleId: artAccent, format: "html", fileKey: `journal/${artAccent}/html.html`, mime: "text/html", sizeBytes: 500 },
    ]);
    await db.insert(schema.citations).values([
      { articleId: artAccent, position: 0, rawText: "Heidegger, M. (1927). Sein und Zeit.", doi: "10.1000/xyz" },
      { articleId: artAccent, position: 1, rawText: "Yalom, I. (1980). Existential Psychotherapy.", doi: null },
    ]);
  });

  /** Extract the export with the REAL unzip and hand back its files. */
  const extract = async (): Promise<Record<string, string>> => {
    const out = { bytes: await makeZip((await svc.journalMetadataEntries(admin, new Date("2026-08-17T12:00:00Z"))).entries, new Date("2026-08-17T12:00:00Z")) };
    const dir = mkdtempSync(join(tmpdir(), "harbour-journal-"));
    dirs.push(dir);
    const zipPath = join(dir, "export.zip");
    writeFileSync(zipPath, out.bytes);
    // Throws on a corrupt archive, which is a test failure. This is the same
    // binary a successor will use.
    execFileSync("unzip", ["-qq", zipPath, "-d", join(dir, "out")]);
    const list = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" }).split("\n").filter(Boolean);
    const files: Record<string, string> = {};
    for (const name of list) files[name] = readFileSync(join(dir, "out", name), "utf8");
    return files;
  };

  it.skipIf(!haveUnzip)("the manifest carries every galley EXACTLY once, at the paths lib/journal-archive.ts renders, in ASCII", async () => {
    const files = await extract();
    const manifest = parseCsv(files["file-manifest.csv"]!);
    const keys = manifest.slice(1).map((r) => r[0]!);

    const galleys = await db.select().from(schema.articleGalleys);
    expect(galleys).toHaveLength(5);
    for (const g of galleys) {
      expect(keys.filter((k) => k === g.fileKey)).toHaveLength(1);
    }
    // The cover and the full-issue PDF are files too, and they are the ones an
    // article-shaped manifest quietly forgets.
    expect(keys).toContain(`journal/issues/${issueId}/cover.jpg`);
    expect(keys).toContain(`journal/issues/${issueId}/issue.pdf`);
    expect(keys).toHaveLength(7);
    // No path collisions: a duplicate would mean one file overwriting another.
    const paths = manifest.slice(1).map((r) => r[1]!);
    expect(new Set(paths).size).toBe(paths.length);

    // One side of this assertion is the layout module itself, not a string
    // typed here: if the manifest and the export script could disagree, this is
    // where it would show.
    const byKey = new Map(manifest.slice(1).map((r) => [r[0]!, r[1]!]));
    const expected = archive.articlePath(
      "harbour",
      { volume: 37, number: 2, year: 2026, slug: "vol-37-no-2" },
      { order: 2, orderWidth: 2, title: "Eschatology and Existential Psychotherapy: An inquiry into the Überwelt", authors: ["Anna C. Rédei", "Ó Súilleabháin"], slug: "eschatology" },
      "pdf",
    );
    expect(byKey.get(`journal/${artAccent}/pdf.pdf`)).toBe(expected);

    // ASCII paths, so macOS's unzip can extract them...
    for (const row of manifest.slice(1)) {
      expect(row[1]).not.toMatch(/[^\x20-\x7e]/);
      if (row[2]) expect(row[2]).not.toMatch(/[^\x20-\x7e]/);
    }
    // ...while the catalogue keeps every accent.
    expect(files["articles.csv"]).toContain("Überwelt");
    expect(files["authors.csv"]).toContain("Ó Súilleabháin");
  });

  it.skipIf(!haveUnzip)("carries the keywords, in articles.csv and the table dump", async () => {
    const files = await extract();
    const rows = parseCsv(files["articles.csv"]!);
    const col = rows[0]!.indexOf("Keywords");
    expect(col).toBeGreaterThan(-1);
    const byId = new Map(rows.slice(1).map((r) => [r[0]!, r]));
    // Semicolons, because a keyword can hold a comma.
    expect(byId.get(artAccent)![col]).toBe("Existential psychotherapy; eschatology, Christian");
    expect(byId.get(artEditorial)![col]).toBe("");

    const table = files["reference/tables/journal_articles.ndjson"]!.trim().split("\n").map((l) => JSON.parse(l) as { id: string; keywords: string[] | null });
    expect(table.find((t) => t.id === artAccent)!.keywords).toEqual(["Existential psychotherapy", "eschatology, Christian"]);
    expect(table.find((t) => t.id === artEditorial)!.keywords).toBeNull();
  });

  it.skipIf(!haveUnzip)("documents every column of every file, in order", async () => {
    const files = await extract();
    const dictionary = parseCsv(files["reference/data-dictionary.csv"]!).slice(1);

    for (const [name, text] of Object.entries(files)) {
      if (!name.endsWith(".csv") || name.startsWith("reference/")) continue;
      const headerRow = parseCsv(text)[0]!;
      const documented = dictionary.filter((d) => d[0] === name).map((d) => d[2]);
      expect(documented, `${name} is not in the data dictionary`).toEqual(headerRow);
      // Position column agrees, so "column 7" means the same in both files.
      dictionary.filter((d) => d[0] === name).forEach((d, i) => expect(Number(d[1])).toBe(i + 1));
    }
  });

});
