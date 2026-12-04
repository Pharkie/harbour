import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { can, roleCan } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Set BEFORE services/storage.ts is imported (it reads STORAGE_DIR once).
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-circular-editor-"));

// The job that reads a new issue into the archive search: off, as in every
// test, so the test asserts what was QUEUED and then runs the job's own body.
const { enqueueNewsletterIndex } = vi.hoisted(() => ({ enqueueNewsletterIndex: vi.fn(async (..._: unknown[]) => undefined) }));
vi.mock("../../src/services/jobs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/jobs.js")>()),
  enqueueNewsletterIndex,
}));

const hasDb = await testDbAvailable();

const png = (): Uint8Array => new Uint8Array(readFileSync(new URL("../../public/apple-touch-icon.png", import.meta.url)));
const otherPng = (): Uint8Array => new Uint8Array(readFileSync(new URL("../../public/favicon-32.png", import.meta.url)));

/** A real PDF with one page per string: its own bytes differ, as the duplicate guard wants. */
async function pdfWith(...pages: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) doc.addPage([595, 842]).drawText(text, { x: 48, y: 760, size: 12, font });
  return doc.save();
}

/**
 * 🛑 THE CIRCULAR EDITOR'S SLICE OF WEBSITE: its own page and its two folders,
 * and nothing else. Every gate is the service's, asked as the role, so a hidden
 * button is not what these pin.
 */
describe.skipIf(!hasDb)("the Circular editor (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let media: typeof import("../../src/services/site-media.js");
  let pages: typeof import("../../src/services/site-pages.js");
  let archive: typeof import("../../src/services/newsletter-archive.js");

  const editorId = "00000000-0000-0000-0000-0000000000c1";
  const websiteId = "00000000-0000-0000-0000-0000000000c2";
  const journalId = "00000000-0000-0000-0000-0000000000c3";
  const circular = { id: editorId, role: "circular_editor" as const };
  const website = { id: websiteId, role: "website_editor" as const };
  const journalAdmin = { id: journalId, role: "journal_admin" as const };

  let archiveFolder: { id: string };
  let coversFolder: { id: string };
  let journalFolder: { id: string };
  let otherFolder: { id: string };
  let circularPage: { id: string };
  let aboutPage: { id: string };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    media = await import("../../src/services/site-media.js");
    pages = await import("../../src/services/site-pages.js");
    archive = await import("../../src/services/newsletter-archive.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    enqueueNewsletterIndex.mockClear();
    await db.insert(schema.members).values([
      { id: editorId, email: "circular@example.com", firstName: "Hilary", lastName: "Carver" },
      { id: websiteId, email: "web@example.com", firstName: "Wen", lastName: "Editor" },
      { id: journalId, email: "journal@example.com", firstName: "Jo", lastName: "Admin" },
    ]);
    const folder = async (values: typeof schema.siteFolders.$inferInsert) => (await db.insert(schema.siteFolders).values(values).returning())[0]!;
    // What the migrations make; tests start empty.
    archiveFolder = await folder({ name: "Back issues", systemKey: "newsletter-archive", membersOnly: true });
    coversFolder = await folder({ name: "Covers", systemKey: "newsletter-covers" });
    journalFolder = await folder({ name: "Journal", systemKey: "journal" });
    otherFolder = await folder({ name: "Policies" });
    circularPage = await pages.createPage(website, { slug: "hermeneutic-circular", title: "Circular", heading: "The Circular" });
    await db.update(schema.sitePages).set({ systemKey: "circular" }).where(eq(schema.sitePages.id, circularPage.id));
    aboutPage = await pages.createPage(website, { slug: "about", title: "About", heading: "About" });
  });

  const issue = async (title: string, folderId?: string) =>
    media.uploadFile(circular, { bytes: await pdfWith(title, "second page"), mime: "application/pdf", filename: `${title}.pdf`, title, ...(folderId ? { folderId } : {}) });

  // ── Pages ────────────────────────────────────────────────────────────────

  it("edits, publishes and takes off the Circular's page, and reads no other page", async () => {
    const page = (await pages.getPage(circular, circularPage.id))!;
    await pages.saveDraft(circular, page.id, { content: { ...page.draft, body: "<p>October 2025 is out.</p>" } });
    expect((await pages.publishPage(circular, page.id)).status).toBe("published");
    expect((await pages.unpublishPage(circular, page.id)).status).toBe("offline");

    await expect(pages.getPage(circular, aboutPage.id)).rejects.toThrow(/access/);
    const about = (await pages.getPage(website, aboutPage.id))!;
    await expect(pages.saveDraft(circular, about.id, { content: { ...about.draft, body: "<p>x</p>" } })).rejects.toThrow(/access/);
    await expect(pages.publishPage(circular, about.id)).rejects.toThrow(/access/);
    await expect(pages.unpublishPage(circular, about.id)).rejects.toThrow(/access/);
    await expect(pages.listVersions(circular, about.id)).rejects.toThrow(/access/);
    await expect(pages.getDraftPage(circular, "about")).rejects.toThrow(/access/);
  });

  it("lists only the Circular's page, and creating, moving and deleting pages stay Website's", async () => {
    expect((await pages.listPages(circular)).map((p) => p.slug)).toEqual(["hermeneutic-circular"]);
    await expect(pages.createPage(circular, { slug: "mine", title: "Mine", heading: "Mine" })).rejects.toThrow(/access/);
    await expect(pages.movePage(circular, circularPage.id, "magazine")).rejects.toThrow(/access/);
    await expect(pages.deletePage(circular, circularPage.id)).rejects.toThrow(/access/);
    // The page is found by its key: a page at that address without the key is not the Circular's.
    await db.update(schema.sitePages).set({ systemKey: null }).where(eq(schema.sitePages.id, circularPage.id));
    await expect(pages.getPage(circular, circularPage.id)).rejects.toThrow(/access/);
    expect(await pages.listPages(circular)).toEqual([]);
  });

  it("does not hold the Journal's pages, and the Journal admin does not hold the Circular's", async () => {
    const jp = await pages.createPage(website, { slug: "journal/about", title: "About", heading: "About the journal" });
    await expect(pages.getPage(circular, jp.id)).rejects.toThrow(/access/);
    await expect(pages.getPage(journalAdmin, circularPage.id)).rejects.toThrow(/access/);
  });

  // ── Files ────────────────────────────────────────────────────────────────

  it("a new issue: the PDF lands in the archive, the cover in covers, and the PDF is queued for the search", async () => {
    const added = await issue("October 2025");
    expect(added.folderId).toBe(archiveFolder.id);
    const cover = await media.uploadFile(circular, { bytes: png(), mime: "image/png", filename: "cover.png", title: "Cover, October 2025" });
    expect(cover.folderId).toBe(coversFolder.id);
    const paired = await media.updateFile(circular, added.id, { coverFileId: cover.id, year: 2025 });
    expect(paired.cover?.id).toBe(cover.id);
    // Queued once: the picture is not an issue.
    expect(enqueueNewsletterIndex.mock.calls).toEqual([[added.id]]);
  });

  it("the job reads the queued issue into the search, and a corrected PDF replaces its text", async () => {
    const added = await issue("April 2026");
    await archive.indexIssue(added.id);
    expect((await archive.indexedIssues()).map((r) => [r.fileId, r.pageCount])).toEqual([[added.id, 2]]);

    const replaced = await media.replaceFile(circular, added.id, { bytes: await pdfWith("April 2026 corrected", "p2", "p3"), mime: "application/pdf", filename: "fixed.pdf" });
    expect(replaced.id).toBe(added.id);
    expect(enqueueNewsletterIndex).toHaveBeenLastCalledWith(added.id);
    await archive.indexIssue(added.id);
    expect((await archive.indexedIssues()).map((r) => r.pageCount)).toEqual([3]);

    // Deleting the issue takes its text with it.
    await media.deleteFile(circular, added.id);
    expect(await archive.indexedIssues()).toEqual([]);
  });

  it("a file the job finds elsewhere is not indexed", async () => {
    const stray = await media.uploadFile(website, { bytes: await pdfWith("Policy", "x"), mime: "application/pdf", filename: "p.pdf", folderId: otherFolder.id });
    await archive.indexIssue(stray.id);
    expect(await archive.indexedIssues()).toEqual([]);
    expect(enqueueNewsletterIndex).not.toHaveBeenCalled();
  });

  it("a Website editor filing a PDF into the archive queues it too", async () => {
    const stray = await media.uploadFile(website, { bytes: await pdfWith("Loose", "x"), mime: "application/pdf", filename: "l.pdf" });
    expect(enqueueNewsletterIndex).not.toHaveBeenCalled();
    await media.moveFiles(website, [stray.id], archiveFolder.id);
    expect(enqueueNewsletterIndex).toHaveBeenCalledWith(stray.id);
  });

  it("🛑 uploads, replaces, renames and deletes only inside its two folders", async () => {
    // A folder it names that is not one of its two is refused, the Journal's included.
    for (const folderId of [otherFolder.id, journalFolder.id]) {
      await expect(media.uploadFile(circular, { bytes: await pdfWith("x", "y"), mime: "application/pdf", filename: "x.pdf", folderId })).rejects.toThrow(/access/);
    }
    const named = await issue("July 2026", archiveFolder.id);
    expect(named.folderId).toBe(archiveFolder.id);

    const policy = await media.uploadFile(website, { bytes: await pdfWith("Policy", "z"), mime: "application/pdf", filename: "p.pdf", folderId: otherFolder.id });
    await expect(media.updateFile(circular, policy.id, { title: "Mine now" })).rejects.toThrow(/access/);
    await expect(media.replaceFile(circular, policy.id, { bytes: await pdfWith("Other"), mime: "application/pdf", filename: "o.pdf" })).rejects.toThrow(/access/);
    await expect(media.deleteFile(circular, policy.id)).rejects.toThrow(/access/);
    await expect(media.fileLinkLines(circular, policy.id)).rejects.toThrow(/access/);
    // Its own: renamed, linked, replaced, deleted.
    expect((await media.updateFile(circular, named.id, { title: "Quarterly Bulletin, July 2026" })).title).toBe("Quarterly Bulletin, July 2026");
    expect(await media.fileLinkLines(circular, named.id)).toEqual([]);
    await media.deleteFile(circular, named.id);
  });

  it("replacing keeps the file, its cover and its place, and refuses another kind", async () => {
    const added = await issue("January 2026");
    const cover = await media.uploadFile(circular, { bytes: png(), mime: "image/png", filename: "c.png" });
    await media.updateFile(circular, added.id, { coverFileId: cover.id });
    const before = (await media.getFileForServing(cover.id))!.bytes.byteLength;
    const swapped = await media.replaceFile(circular, cover.id, { bytes: otherPng(), mime: "image/png", filename: "c2.png" });
    expect(swapped.id).toBe(cover.id);
    expect((await media.getFileForServing(cover.id))?.bytes.byteLength).not.toBe(before);
    expect((await media.listFilesWithLists(circular)).files.find((f) => f.id === added.id)?.cover?.id).toBe(cover.id);
    await expect(media.replaceFile(circular, cover.id, { bytes: await pdfWith("no"), mime: "application/pdf", filename: "n.pdf" })).rejects.toThrow(/picture/);
    await expect(media.replaceFile(circular, added.id, { bytes: png(), mime: "image/png", filename: "n.png" })).rejects.toThrow(/same type/);
  });

  it("never files, moves or covers from outside: a folder change and a cover from another folder are refused", async () => {
    const added = await issue("March 2026");
    await expect(media.updateFile(circular, added.id, { folderId: otherFolder.id })).rejects.toThrow(/access/);
    await expect(media.moveFiles(circular, [added.id], coversFolder.id)).rejects.toThrow(/access/);
    const outside = await media.uploadFile(website, { bytes: png(), mime: "image/png", filename: "o.png", folderId: otherFolder.id });
    await expect(media.updateFile(circular, added.id, { coverFileId: outside.id })).rejects.toThrow(/access/);
  });

  it("sees the public library and its own folders, and no other members-only folder", async () => {
    await db.update(schema.siteFolders).set({ membersOnly: true }).where(eq(schema.siteFolders.id, otherFolder.id));
    const hidden = await media.uploadFile(website, { bytes: await pdfWith("Hidden"), mime: "application/pdf", filename: "h.pdf", folderId: otherFolder.id });
    const mine = await issue("May 2026");
    const ids = (await media.listFilesWithLists(circular)).files.map((f) => f.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(hidden.id);
    const folders = (await media.listFoldersWithLists(circular)).folders.map((f) => f.id);
    expect(folders).toEqual(expect.arrayContaining([archiveFolder.id, coversFolder.id]));
    expect(folders).not.toContain(otherFolder.id);
  });

  it("makes, renames, moves and deletes no folder, and its two stay system folders", async () => {
    await expect(media.createFolder(circular, { name: "Mine" })).rejects.toThrow(/access/);
    await expect(media.renameFolder(circular, archiveFolder.id, { name: "Back" })).rejects.toThrow(/access/);
    await expect(media.setFolderMembersOnly(circular, coversFolder.id, true)).rejects.toThrow(/access/);
    await expect(media.moveFolderTo(circular, coversFolder.id, archiveFolder.id)).rejects.toThrow(/access/);
    await expect(media.deleteFolder(circular, archiveFolder.id)).rejects.toThrow(/access/);
    // Not even Website renames one.
    await expect(media.renameFolder(website, archiveFolder.id, { name: "Back" })).rejects.toThrow(/needs this folder/);
  });

  it("the Journal admin still uploads to Journal only, by the same rule", async () => {
    const mine = await media.uploadFile(journalAdmin, { bytes: await pdfWith("J"), mime: "application/pdf", filename: "j.pdf" });
    expect(mine.folderId).toBe(journalFolder.id);
    await expect(media.uploadFile(journalAdmin, { bytes: await pdfWith("K"), mime: "application/pdf", filename: "k.pdf", folderId: archiveFolder.id })).rejects.toThrow(/access/);
    expect(enqueueNewsletterIndex).not.toHaveBeenCalled();
  });

  it("the Journal admin adds to Journal and cannot rename, re-cover, replace or delete its files", async () => {
    const mine = await media.uploadFile(journalAdmin, { bytes: await pdfWith("J2"), mime: "application/pdf", filename: "j2.pdf" });
    await expect(media.updateFile(journalAdmin, mine.id, { title: "Renamed" })).rejects.toThrow();
    await expect(media.updateFile(journalAdmin, mine.id, { sortOrder: 3 })).rejects.toThrow();
    await expect(media.replaceFile(journalAdmin, mine.id, { bytes: await pdfWith("J3"), mime: "application/pdf", filename: "j3.pdf" })).rejects.toThrow();
    await expect(media.deleteFile(journalAdmin, mine.id)).rejects.toThrow();
    await expect(media.fileLinkLines(journalAdmin, mine.id)).rejects.toThrow();
  });

  it("a queue failure does not fail an upload that saved", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    enqueueNewsletterIndex.mockRejectedValueOnce(new Error("queue down"));
    const issue = await media.uploadFile(circular, { bytes: await pdfWith("Queue down"), mime: "application/pdf", filename: "q.pdf" });
    expect(issue.folderId).toBe(archiveFolder.id);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("moving an issue out of the archive clears its indexed text", async () => {
    const issue = await media.uploadFile(circular, { bytes: await pdfWith("Leaving"), mime: "application/pdf", filename: "l.pdf" });
    await archive.saveIssuePages(issue.id, ["Leaving text"]);
    await media.moveFiles(website, [issue.id], otherFolder.id);
    expect(await db.select().from(schema.hcIssuePage).where(eq(schema.hcIssuePage.siteFileId, issue.id))).toHaveLength(0);
  });

  it("a page with a system key cannot be deleted, even by Website", async () => {
    await expect(pages.deletePage(website, circularPage.id)).rejects.toThrow(/can't be deleted/);
    const [still] = await db.select().from(schema.sitePages).where(eq(schema.sitePages.id, circularPage.id));
    expect(still?.systemKey).toBe("circular");
  });

  // ── Everything else ─────────────────────────────────────────────────────

  it("holds no People, settings or other section, and still reads the postal list", () => {
    for (const section of ["people", "journal", "events", "emails", "donations", "settings", "website"] as const) {
      expect(roleCan(circular, section, "read"), section).toBe(false);
    }
    expect(can(circular, "person.basic", "read")).toBe(false);
    expect(can(circular, "people.list", "read")).toBe(false);
    expect(can(circular, "reports.postal-list", "read")).toBe(true);
  });

  it("a key lowered below the role's own holds no home", async () => {
    const lowered = { ...circular, viaKey: { id: "k", name: "k", grants: { "reports.postal-list": "read" } as const } };
    expect(await pages.listPages(lowered).catch(() => "refused")).toBe("refused");
    await expect(media.uploadFile(lowered, { bytes: png(), mime: "image/png", filename: "x.png" })).rejects.toThrow(/Website/);
  });
});
