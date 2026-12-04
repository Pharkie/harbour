import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 Set BEFORE services/storage.ts is imported: it reads STORAGE_DIR once, at
// module load, and defaults to /data/uploads, which is the container's path and
// does not exist on a developer's machine. Same guard as the journal-import and
// member-erase suites.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-website-media-"));

const hasDb = await testDbAvailable();

/**
 * A REAL image: the organisation's email mark, off disk. The first version of this
 * helper hand-built a PNG and Jimp refused it — a chunk-length arithmetic slip
 * put four stray bytes in every chunk, which `file` still called a valid PNG.
 * That is the reality-check rule exactly: one side of the assertion has to come
 * from a real artefact, and there is one in the repo.
 */
const png = (): Uint8Array => new Uint8Array(readFileSync(new URL("../../public/apple-touch-icon.png", import.meta.url)));

/** A genuinely DIFFERENT real image, for the cases that need two. Same bytes
 *  would now be refused as a duplicate, which is the point of that guard. */
const otherPng = (): Uint8Array => new Uint8Array(readFileSync(new URL("../../public/favicon-32.png", import.meta.url)));

/** And a third, for the one case that needs three in a single test. */
const thirdPng = (): Uint8Array => Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));

const pdf = (): Uint8Array => new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
/** A second, different PDF — the duplicate guard is on the BYTES. */
const otherPdf = (): Uint8Array => new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Note (two) >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");

// ONE library, with folders. Behind Website → Files.
describe.skipIf(!hasDb)("website files (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let media: typeof import("../../src/services/site-media.js");
  let pages: typeof import("../../src/services/site-pages.js");
  let storage: typeof import("../../src/services/storage.js");

  const editorId = "00000000-0000-0000-0000-0000000000f1";
  const editor = { id: editorId, role: "website_editor" as const };
  const eventsAdmin = { id: "00000000-0000-0000-0000-0000000000f2", role: "events_admin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    media = await import("../../src/services/site-media.js");
    pages = await import("../../src/services/site-pages.js");
    storage = await import("../../src/services/storage.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: editorId, email: "media@example.com", firstName: "Ed", lastName: "Itor" },
      // A REAL ROW, because uploads record who made them, so an upload that
      // reaches the insert needs an actor that exists.
      { id: eventsAdmin.id, email: "events@example.com", firstName: "Eve", lastName: "Nts" },
    ]);
  });

  const anImage = () => media.uploadFile(editor, { bytes: png(), mime: "image/png", filename: "cover.png" });
  const aPdf = (title: string, folderId?: string) =>
    media.uploadFile(editor, { bytes: pdf(), mime: "application/pdf", filename: "scan0001.pdf", title, folderId });

  /** What the journal_files_folder and site_folders_system_key migrations make; tests start empty. */
  const journalFolder = async () => {
    const [row] = await db.insert(schema.siteFolders).values({ name: "Journal", systemKey: "journal" }).returning();
    return row!;
  };

  it("stores an uploaded image and can serve the bytes back", async () => {
    const image = await anImage();
    // The real file's dimensions, whatever they are — asserted as "recorded"
    // rather than as a number typed from memory.
    expect(image.kind).toBe("image");
    expect(image.width).toBeGreaterThan(0);
    expect(image.height).toBeGreaterThan(0);
    const served = await media.getFileForServing(image.id);
    expect(served?.bytes.byteLength).toBeGreaterThan(0);
    expect(served?.contentType).toBe("image/png");
    // A picture's public address is the one page bodies already carry.
    expect(image.url).toBe(`/api/website/image/${image.id}`);
  });

  it("serves a document from the same table, at the document address", async () => {
    const doc = await aPdf("Code of Ethics");
    expect(doc.kind).toBe("pdf");
    expect(doc.url).toBe(`/api/website/document/${doc.id}`);
    expect((await media.getFileForServing(doc.id))?.contentType).toBe("application/pdf");
  });

  it("renaming moves the stored file, and the old key stops existing", async () => {
    const image = await media.uploadFile(editor, { bytes: png(), mime: "image/png", filename: "IMG_4821.png" });
    const [before] = await db.select().from(schema.siteFiles).where(eq(schema.siteFiles.id, image.id));
    const oldKey = before!.storageKey;

    const renamed = await media.updateFile(editor, image.id, { title: "Newsletter cover, spring" });
    expect(renamed.filename).toBe("newsletter-cover-spring.png");

    const [after] = await db.select().from(schema.siteFiles).where(eq(schema.siteFiles.id, image.id));
    expect(after!.storageKey).not.toBe(oldKey);
    expect(after!.storageKey).toContain("newsletter-cover-spring.png");
    // The bytes moved rather than being copied and forgotten: the new key
    // serves, the old one is gone.
    expect(await storage.getObject(after!.storageKey)).not.toBeNull();
    expect(await storage.getObject(oldKey)).toBeNull();

    // The URL never moved, which is why a rename needs no redirect.
    expect(renamed.url).toBe(image.url);
    expect(renamed.originalFilename).toBe("IMG_4821.png");
  });

  it("refuses the same bytes twice ACROSS the one library, and names the one already there", async () => {
    // Uploading the same file twice must not make two identical library
    // entries, whether the second time or the fiftieth. One table, so one
    // check.
    await media.uploadFile(editor, { bytes: png(), mime: "image/png", filename: "cover.png", title: "The cover" });
    await expect(
      // A different NAME, the same bytes: still the same picture.
      media.uploadFile(editor, { bytes: png(), mime: "image/png", filename: "cover-copy.png" }),
    ).rejects.toThrow(/already in the library, as "The cover"/);

    await aPdf("Code of Ethics");
    await expect(media.uploadFile(editor, { bytes: pdf(), mime: "application/pdf", filename: "b.pdf", title: "Ethics again" })).rejects.toThrow(
      /already in the library, as "Code of Ethics"/,
    );
  });

  it("refuses a file that isn't an image, by TYPE rather than by extension", async () => {
    // `.png` on a PDF: the mime is what decides, and a PDF is filed as a PDF.
    const filed = await media.uploadFile(editor, { bytes: pdf(), mime: "application/pdf", filename: "not-really.png", title: "Actually a PDF" });
    expect(filed.kind).toBe("pdf");
    // A picture we cannot re-encode is refused as an image, not filed as other.
    await expect(media.uploadFile(editor, { bytes: png(), mime: "image/webp", filename: "x.webp" })).rejects.toThrow(/isn't an image/);
  });

  // ── Where a file is used ──────────────────────────────────────────────────

  const bodyPage = (heading: string, body: string) => ({ title: heading, heading, description: "", body });

  it("🛑 refuses to delete a picture used in a page's body, and says which", async () => {
    // One HTML body, an <img> in it, no uuid field. Under-matching here is a
    // broken picture on the public site.
    const image = await anImage();
    const page = await pages.createPage(editor, { slug: "inline-use", title: "Inline", heading: "Inline" });
    // `image.url` is the service's own address for the file — the one it hands
    // the editor and the one the editor writes into the body.
    await pages.saveDraft(editor, page.id, {
      content: bodyPage("Inline", `<p>Words</p><figure><img src="${image.url}" alt="A cover"></figure>`),
    });
    await expect(media.deleteFile(editor, image.id)).rejects.toThrow(/inline-use/);

    // Removed from the page, it deletes.
    await pages.saveDraft(editor, page.id, { content: bodyPage("Inline", "<p>Words</p>") });
    await media.deleteFile(editor, image.id);
    expect(await media.listFiles(editor)).toHaveLength(0);
  });

  it("reports where each file is used, and flags the ones on no page", async () => {
    const used = await anImage();
    const spare = await media.uploadFile(editor, { bytes: otherPng(), mime: "image/png", filename: "spare.png", title: "Spare" });
    const page = await pages.createPage(editor, { slug: "uses-one", title: "Uses one", heading: "Uses one" });
    await pages.saveDraft(editor, page.id, { content: bodyPage("Uses one", `<figure><img src="${used.url}" alt=""></figure>`) });

    const list = await media.listFiles(editor);
    expect(list.find((f) => f.id === used.id)?.usedOn).toEqual(["/uses-one"]);
    expect(list.find((f) => f.id === spare.id)?.usedOn).toEqual([]);
  });

  it("🛑 counts a file a Document list shows as used, and names the page", async () => {
    // Counting only placed files called every policy "Not used", and deleting
    // one took it off the public list without a word.
    const policies = await media.createFolder(editor, { name: "Policies" });
    const older = await media.createFolder(editor, { name: "Older", parentId: policies.id });
    const ethics = await aPdf("Code of Ethics", policies.id);
    const retired = await media.uploadFile(editor, { bytes: otherPdf(), mime: "application/pdf", filename: "old.pdf", title: "Old policy", folderId: older.id });
    const photo = await media.uploadFile(editor, { bytes: png(), mime: "image/png", filename: "photo.png", title: "Photo", folderId: policies.id });
    const cover = await media.uploadFile(editor, { bytes: otherPng(), mime: "image/png", filename: "cover.png", title: "Cover" });
    await media.updateFile(editor, ethics.id, { coverFileId: cover.id });
    const page = await pages.createPage(editor, { slug: "our-policies", title: "Policies", heading: "Policies" });
    // A DRAFT, never published: a list in a draft is a list the day it goes live.
    await pages.saveDraft(editor, page.id, { content: bodyPage("Policies", `<div data-block="documents" data-folder="${policies.id}"></div>`) });

    const { files, listedOn } = await media.listFilesWithLists(editor);
    const usedOn = (id: string) => files.find((f) => f.id === id)?.usedOn;
    expect(usedOn(ethics.id)).toEqual(["/our-policies"]);
    // The list shows its subfolders too.
    expect(usedOn(retired.id)).toEqual(["/our-policies"]);
    // It never shows a picture filed beside the policies…
    expect(usedOn(photo.id)).toEqual([]);
    // …but it does show a document's cover.
    expect(usedOn(cover.id)).toEqual(["/our-policies"]);
    expect(listedOn[ethics.id]).toEqual(["/our-policies"]);
    expect(listedOn[cover.id]).toBeUndefined();

    // The folder the list names, and only that one: deleting a subfolder moves
    // its files up into the listed folder, so that page keeps its list.
    const folderLists = (await media.listFoldersWithLists(editor)).listedOn;
    expect(folderLists[policies.id]).toEqual(["/our-policies"]);
    expect(folderLists[older.id]).toBeUndefined();

    // Listed is not placed: the list only shrinks, so deleting is allowed and
    // the confirmation is what names the page.
    await media.deleteFile(editor, retired.id);
    expect((await media.listFiles(editor)).some((f) => f.id === retired.id)).toBe(false);
  });

  // ── Folders ───────────────────────────────────────────────────────────────

  it("creates a folder, refuses a second one by the same name, and counts what is in it", async () => {
    const policies = await media.createFolder(editor, { name: "Policies" });
    await expect(media.createFolder(editor, { name: "  policies " })).rejects.toThrow(/already a folder/);
    await expect(media.createFolder(editor, { name: "   " })).rejects.toThrow(/name/);

    await aPdf("Code of Ethics", policies.id);
    const [listed] = await media.listFolders(editor);
    expect(listed?.fileCount).toBe(1);
  });

  it("🛑 deleting a folder unfiles its files rather than destroying them", async () => {
    // "Delete folder" means the other thing everywhere else a person has met
    // it, so this is the invariant the screen's wording rests on.
    const folder = await media.createFolder(editor, { name: "Annual accounts" });
    const doc = await aPdf("2023 Society Accounts", folder.id);
    expect(doc.folderId).toBe(folder.id);
    expect(doc.folderName).toBe("Annual accounts");

    expect(await media.deleteFolder(editor, folder.id)).toEqual({ files: 1, folders: 0 });
    const [survivor] = await media.listFiles(editor);
    expect(survivor?.id).toBe(doc.id);
    expect(survivor?.folderId).toBeNull();
    // And the bytes are still there.
    expect(await media.getFileForServing(doc.id)).not.toBeNull();
  });

  // ── Nesting ───────────────────────────────────────────────────────────────

  it("moves a folder into another folder and refuses to let the tree eat its own tail", async () => {
    const governance = await media.createFolder(editor, { name: "Governance" });
    const accounts = await media.createFolder(editor, { name: "Accounts" });
    const y2024 = await media.createFolder(editor, { name: "2024", parentId: accounts.id });

    const after = await media.moveFolderTo(editor, accounts.id, governance.id);
    expect(after.find((x) => x.id === accounts.id)?.parentId).toBe(governance.id);

    // Into itself, and into its own descendant — both cycles, both refused.
    await expect(media.moveFolderTo(editor, accounts.id, accounts.id)).rejects.toThrow(/inside itself/);
    await expect(media.moveFolderTo(editor, governance.id, y2024.id)).rejects.toThrow(/inside itself/);

    // Back to the top level.
    const rooted = await media.moveFolderTo(editor, accounts.id, null);
    expect(rooted.find((x) => x.id === accounts.id)?.parentId).toBeNull();
  });

  it("🛑 deleting a nested folder lifts its files and subfolders to its parent", async () => {
    const governance = await media.createFolder(editor, { name: "Governance" });
    const accounts = await media.createFolder(editor, { name: "Accounts", parentId: governance.id });
    const y2024 = await media.createFolder(editor, { name: "2024", parentId: accounts.id });
    const doc = await aPdf("2024 Society Accounts", accounts.id);

    expect(await media.deleteFolder(editor, accounts.id)).toEqual({ files: 1, folders: 1 });
    const folders = await media.listFolders(editor);
    expect(folders.find((x) => x.id === y2024.id)?.parentId).toBe(governance.id);
    const [survivor] = await media.listFiles(editor, { query: "2024 Society Accounts" });
    expect(survivor?.folderId).toBe(governance.id);
    expect(await media.getFileForServing(doc.id)).not.toBeNull();
  });

  it("🛑 a public folder listing carries its subtree, so reorganising cannot empty a page", async () => {
    const accounts = await media.createFolder(editor, { name: "Accounts" });
    const y2024 = await media.createFolder(editor, { name: "2024", parentId: accounts.id });
    const y2023 = await media.createFolder(editor, { name: "2023", parentId: accounts.id });
    await media.createFolder(editor, { name: "Drafts", parentId: accounts.id }); // stays empty → pruned
    await aPdf("2024 Society Accounts", y2024.id);
    await media.uploadFile(editor, { bytes: otherPdf(), mime: "application/pdf", filename: "d.pdf", title: "Direct file", folderId: accounts.id });
    // A picture in a documents folder stays off the public list.
    await media.uploadFile(editor, { bytes: png(), mime: "image/png", filename: "p.png", folderId: y2023.id });

    const listing = (await media.listPublicFolders([accounts.id])).get(accounts.id);
    expect(listing?.files.map((f) => f.title)).toEqual(["Direct file"]);
    // 2024 has the PDF; 2023 held only a picture and Drafts held nothing — both pruned.
    expect(listing?.folders.map((f) => f.name)).toEqual(["2024"]);
    expect(listing?.folders[0]?.files.map((f) => f.title)).toEqual(["2024 Society Accounts"]);

    // The heading follows a rename with nothing touching the page.
    await media.renameFolder(editor, y2024.id, { name: "Year 2024" });
    const renamed = (await media.listPublicFolders([accounts.id])).get(accounts.id);
    expect(renamed?.folders[0]?.name).toBe("Year 2024");
  });

  it("moves a file between folders, and unfiles it", async () => {
    const one = await media.createFolder(editor, { name: "Policies" });
    const two = await media.createFolder(editor, { name: "Member forms" });
    const doc = await aPdf("Complaints Procedure", one.id);

    expect((await media.updateFile(editor, doc.id, { folderId: two.id })).folderName).toBe("Member forms");
    expect((await media.updateFile(editor, doc.id, { folderId: null })).folderId).toBeNull();
    await expect(media.updateFile(editor, doc.id, { folderId: "00000000-0000-0000-0000-0000000000aa" })).rejects.toThrow(/folder/);
  });

  it("🛑 refuses a file whose bytes don't match the type it claims", async () => {
    // The mime type is the browser's claim. A file served as application/pdf
    // should BE one — the signature check is what stands between a mislabelled
    // upload and the public document route.
    const notAPdf = new TextEncoder().encode("<html>not a pdf at all</html>");
    await expect(media.uploadFile(editor, { bytes: notAPdf, mime: "application/pdf", filename: "policy.pdf" })).rejects.toThrow(
      /contents don't match \.pdf/,
    );
    const notAnXlsx = new TextEncoder().encode("plain text");
    await expect(media.uploadFile(editor, { bytes: notAnXlsx, mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", filename: "a.xlsx" })).rejects.toThrow(
      /contents don't match \.xlsx/,
    );
  });

  it("keeps a section-scoped role out of the library", async () => {
    await expect(media.listFiles(eventsAdmin)).rejects.toThrow(/access/);
    await expect(media.listFolders(eventsAdmin)).rejects.toThrow(/access/);
    await expect(media.uploadFile(eventsAdmin, { bytes: png(), mime: "image/png", filename: "x.png" })).rejects.toThrow(/access/);
    await expect(media.createFolder(eventsAdmin, { name: "Theirs" })).rejects.toThrow(/access/);
  });

  // 🛑 A JOURNAL ADMIN'S PICKERS: the library's list and its upload, nothing more
  // (ruling of 28 Nov). The page editor of a journal page reads the same library.
  it("lets a Journal admin list the library and upload to it, and nothing else", async () => {
    const journalAdmin = { id: "00000000-0000-0000-0000-0000000000f3", role: "journal_admin" as const };
    await db.insert(schema.members).values({ id: journalAdmin.id, email: "journal@example.com", firstName: "Jo", lastName: "Urnal" });
    const existing = await anImage();
    const folder = await media.createFolder(editor, { name: "Policies" });
    await journalFolder();

    const listed = await media.listFilesWithLists(journalAdmin);
    expect(listed.files.map((f) => f.id)).toContain(existing.id);
    expect((await media.listFoldersWithLists(journalAdmin)).folders.map((f) => f.id)).toContain(folder.id);

    const added = await media.uploadFile(journalAdmin, { bytes: otherPdf(), mime: "application/pdf", filename: "j.pdf", title: "Journal policy" });
    expect(added.kind).toBe("pdf");
    const picture = await media.uploadFile(journalAdmin, { bytes: otherPng(), mime: "image/png", filename: "j.png" });
    expect(picture.kind).toBe("image");

    // Everything that changes what is already there stays Website's.
    await expect(media.deleteFile(journalAdmin, existing.id)).rejects.toThrow(/access/);
    await expect(media.updateFile(journalAdmin, existing.id, { title: "Renamed" })).rejects.toThrow(/access/);
    await expect(media.moveFiles(journalAdmin, [existing.id], folder.id)).rejects.toThrow(/access/);
    await expect(media.createFolder(journalAdmin, { name: "Mine" })).rejects.toThrow(/access/);
    await expect(media.deleteFolder(journalAdmin, folder.id)).rejects.toThrow(/access/);
  });

  it("🛑 a Journal admin uploads into Journal, and sees public files and Journal's own, nothing else", async () => {
    const journalAdmin = { id: "00000000-0000-0000-0000-0000000000f3", role: "journal_admin" as const };
    await db.insert(schema.members).values({ id: journalAdmin.id, email: "journal@example.com", firstName: "Jo", lastName: "Urnal" });
    // What the migration (journal_files_folder) makes; tests start empty.
    const journal = await journalFolder();
    const open = await media.createFolder(editor, { name: "Policies" });
    const closed = await media.createFolder(editor, { name: "Archive" });
    await media.setFolderMembersOnly(editor, closed.id, true);
    await media.setFolderMembersOnly(editor, journal.id, true);
    const secret = await media.uploadFile(editor, { bytes: otherPdf(), mime: "application/pdf", filename: "s.pdf", title: "Members minutes", folderId: closed.id });
    const visible = await media.uploadFile(editor, { bytes: pdf(), mime: "application/pdf", filename: "v.pdf", title: "Public policy", folderId: open.id });
    const mine = await media.uploadFile(editor, { bytes: thirdPng(), mime: "image/png", filename: "m.png", folderId: journal.id });

    // A folder they name is refused; none named lands in Journal.
    await expect(media.uploadFile(journalAdmin, { bytes: otherPng(), mime: "image/png", filename: "a.png", folderId: open.id })).rejects.toThrow(/access/);
    const landed = await media.uploadFile(journalAdmin, { bytes: otherPng(), mime: "image/png", filename: "a.png" });
    expect(landed.folderId).toBe(journal.id);

    const files = (await media.listFilesWithLists(journalAdmin)).files.map((f) => f.id);
    expect(files).toEqual(expect.arrayContaining([visible.id, mine.id, landed.id]));
    expect(files).not.toContain(secret.id);
    const folders = (await media.listFoldersWithLists(journalAdmin)).folders.map((f) => f.id);
    expect(folders).toEqual(expect.arrayContaining([open.id, journal.id]));
    expect(folders).not.toContain(closed.id);
    // The Website editor still sees all of it.
    expect((await media.listFilesWithLists(editor)).files.map((f) => f.id)).toContain(secret.id);
  });

  it("🛑 Journal edit with Website read only uploads into Journal, never a folder it names", async () => {
    const reader = { id: "00000000-0000-0000-0000-0000000000f4", role: "superadmin" as const, viaKey: { id: "k1", name: "test key", grants: { journal: "edit", website: "read" } as const } };
    await db.insert(schema.members).values({ id: reader.id, email: "reader@example.com", firstName: "Re", lastName: "Ader" });
    const journal = await journalFolder();
    const open = await media.createFolder(editor, { name: "Open" });
    await expect(media.uploadFile(reader, { bytes: otherPng(), mime: "image/png", filename: "r.png", folderId: open.id })).rejects.toThrow(/Website: Edit/);
    const landed = await media.uploadFile(reader, { bytes: otherPng(), mime: "image/png", filename: "r.png" });
    expect(landed.folderId).toBe(journal.id);
  });

  it("a Journal admin sees a members-only file in a subfolder of Journal", async () => {
    const journalAdmin = { id: "00000000-0000-0000-0000-0000000000f3", role: "journal_admin" as const };
    await db.insert(schema.members).values({ id: journalAdmin.id, email: "journal@example.com", firstName: "Jo", lastName: "Urnal" });
    const journal = await journalFolder();
    const sub = await media.createFolder(editor, { name: "2026", parentId: journal.id });
    await media.setFolderMembersOnly(editor, sub.id, true);
    const inSub = await media.uploadFile(editor, { bytes: otherPdf(), mime: "application/pdf", filename: "s.pdf", title: "Issue draft", folderId: sub.id });
    expect((await media.listFilesWithLists(journalAdmin)).files.map((f) => f.id)).toContain(inSub.id);
    expect((await media.listFoldersWithLists(journalAdmin)).folders.map((f) => f.id)).toContain(sub.id);
  });

  it("🛑 a system folder cannot be renamed, moved or deleted by anyone, and is found by its key not its name", async () => {
    const superadmin = { role: "superadmin" as const };
    const journal = await journalFolder();
    const other = await media.createFolder(editor, { name: "Policies" });
    for (const who of [editor, superadmin]) {
      await expect(media.renameFolder(who, journal.id, { name: "Periodical" })).rejects.toThrow(/can't be renamed, moved or deleted/);
      await expect(media.moveFolderTo(who, journal.id, other.id)).rejects.toThrow(/can't be renamed, moved or deleted/);
      await expect(media.deleteFolder(who, journal.id)).rejects.toThrow(/can't be renamed, moved or deleted/);
    }
    // A second folder called Journal elsewhere is not the system one.
    await media.createFolder(editor, { name: "Journal", parentId: other.id });
    const journalAdmin = { id: "00000000-0000-0000-0000-0000000000f3", role: "journal_admin" as const };
    await db.insert(schema.members).values({ id: journalAdmin.id, email: "journal@example.com", firstName: "Jo", lastName: "Urnal" });
    const landed = await media.uploadFile(journalAdmin, { bytes: otherPng(), mime: "image/png", filename: "a.png" });
    expect(landed.folderId).toBe(journal.id);
    // Its subfolders stay the Website editor's to change.
    const sub = await media.createFolder(editor, { name: "2026", parentId: journal.id });
    await media.renameFolder(editor, sub.id, { name: "2027" });
    await media.deleteFolder(editor, sub.id);
  });

  it("🛑 the newsletter's archive and covers folders are system folders too, and still found by id after a refused rename", async () => {
    const superadmin = { role: "superadmin" as const };
    const archive = await media.ensureFolderById(editor, { id: "c5a71f38-9d24-4e6b-8a07-3f1b2e6c94d5", name: "Newsletter back issues", membersOnly: true, systemKey: "newsletter-archive" });
    const covers = await media.ensureFolderById(editor, { id: "6fc4846d-1bba-403b-ad6f-f44326d5c69e", name: "Newsletter covers", systemKey: "newsletter-covers" });
    for (const folder of [archive, covers]) {
      for (const who of [editor, superadmin]) {
        await expect(media.renameFolder(who, folder.id, { name: "Renamed" })).rejects.toThrow(/can't be renamed, moved or deleted/);
        await expect(media.moveFolderTo(who, folder.id, null)).rejects.toThrow(/can't be renamed, moved or deleted/);
        await expect(media.deleteFolder(who, folder.id)).rejects.toThrow(/can't be renamed, moved or deleted/);
      }
    }
    const found = (await media.listFolders(editor)).find((f) => f.id === archive.id);
    expect(found?.name).toBe("Newsletter back issues");
    expect(found?.system).toBe(true);
  });

  it("refuses a Journal admin's upload when there is no Journal folder, and files it nowhere", async () => {
    const journalAdmin = { id: "00000000-0000-0000-0000-0000000000f3", role: "journal_admin" as const };
    await db.insert(schema.members).values({ id: journalAdmin.id, email: "journal@example.com", firstName: "Jo", lastName: "Urnal" });
    await expect(media.uploadFile(journalAdmin, { bytes: otherPng(), mime: "image/png", filename: "a.png" })).rejects.toThrow(/folder is missing/);
    expect((await media.listFilesWithLists(editor)).files).toHaveLength(0);
  });

  it("🛑 a folder a page's Document list shows cannot be deleted or moved, by anyone, but can be renamed", async () => {
    const superadmin = { role: "superadmin" as const };
    const policies = await media.createFolder(editor, { name: "Policies" });
    const elsewhere = await media.createFolder(editor, { name: "Archive" });
    const page = await pages.createPage(editor, { slug: "our-policies", title: "Policies", heading: "Policies" });
    await pages.saveDraft(editor, page.id, { content: bodyPage("Policies", `<div data-block="documents" data-folder="${policies.id}"></div>`) });
    for (const who of [editor, superadmin]) {
      await expect(media.deleteFolder(who, policies.id)).rejects.toThrow(/our-policies/);
      await expect(media.moveFolderTo(who, policies.id, elsewhere.id)).rejects.toThrow(/our-policies/);
    }
    await expect(media.renameFolder(editor, policies.id, { name: "Our policies" })).resolves.toBeDefined();
  });

  it("gives a role with neither Website nor Journal nothing, and a Website editor the same as before", async () => {
    // events_admin holds neither; the test above covers the rest of its refusals.
    await expect(media.listFilesWithLists(eventsAdmin)).rejects.toThrow(/access/);
    await expect(media.listFoldersWithLists(eventsAdmin)).rejects.toThrow(/access/);
    await expect(media.uploadFile(eventsAdmin, { bytes: otherPng(), mime: "image/png", filename: "x.png" })).rejects.toThrow(/access/);
    const image = await anImage();
    const listed = await media.listFilesWithLists(editor);
    expect(listed.files.map((f) => f.id)).toContain(image.id);
    await media.updateFile(editor, image.id, { title: "Renamed" });
    await media.deleteFile(editor, image.id);
  });

  // ── The picture half, for a section that is not Website ───────────────────
  //
  // An events admin has `website: "none"` and still has to put a headshot on an
  // event. `listPictures`/`uploadPicture`/`describePicture` take the section as
  // an argument so that can happen without a second upload path.

  it("lets an events admin see, add and describe PICTURES — and nothing else", async () => {
    // Everything the Website section's own doors offer stays shut (above), but
    // the picture door opens.
    const added = await media.uploadPicture(eventsAdmin, "events", { bytes: png(), mime: "image/png", filename: "headshot.png" });
    expect((await media.listPictures(eventsAdmin, "events")).map((i) => i.id)).toEqual([added.id]);

    // It lands in an ordinary folder named for the section, so the root does
    // not silt up with headshots.
    expect(added.folderName).toBe("Events");
    // And the folder is REUSED, not minted again on the next upload.
    const second = await media.uploadPicture(eventsAdmin, "events", { bytes: otherPng(), mime: "image/png", filename: "promo.png" });
    expect(second.folderId).toBe(added.folderId);

    // A description is the one property of a library file another section may
    // set — otherwise a picture an events admin uploads could never be
    // described at all, by anyone but a superadmin.
    const described = await media.describePicture(eventsAdmin, "events", added.id, "  Ada Nkemelu, head and shoulders  ");
    expect(described.alt).toBe("Ada Nkemelu, head and shoulders");
    // Blank clears it rather than storing an empty string.
    expect((await media.describePicture(eventsAdmin, "events", added.id, "   ")).alt).toBeNull();

    // 🛑 AND ONLY INSIDE ITS OWN FOLDER. Without this, holding events:write
    // would let somebody rewrite the words under a photograph on /about/history
    // — a page in a section they cannot otherwise see at all.
    const websites = await media.uploadFile(editor, { bytes: thirdPng(), mime: "image/png", filename: "history.png" });
    await expect(media.describePicture(eventsAdmin, "events", websites.id, "not yours")).rejects.toThrow(/filed outside Events/);
    // The Website section owns the library, so it is bounded by nothing.
    expect((await media.describePicture(editor, "website", websites.id, "Theirs to describe")).alt).toBe("Theirs to describe");
    // The list says so per picture, so the event editor offers the box only
    // where the service would take it.
    expect(added.describable).toBe(true);
    const describable = new Map((await media.listPictures(eventsAdmin, "events")).map((i) => [i.id, i.describable]));
    expect(describable.get(added.id)).toBe(true);
    expect(describable.get(websites.id)).toBe(false);

    // A DOCUMENT is not a picture, whichever door it arrives at.
    await expect(media.uploadPicture(eventsAdmin, "events", { bytes: pdf(), mime: "application/pdf", filename: "x.pdf" })).rejects.toThrow(
      /isn't an image/,
    );
    // And the picture door is still a door: a role with no events permission is
    // refused at it, so this is not a way round the capability table.
    await expect(media.listPictures(editor, "events")).rejects.toThrow(/access/);
  });

  it("refuses to delete a picture an EVENT is using, and says which event", async () => {
    const promo = await anImage();
    const headshot = await media.uploadPicture(eventsAdmin, "events", { bytes: otherPng(), mime: "image/png", filename: "face.png" });
    const guestHeadshot = await media.uploadPicture(eventsAdmin, "events", { bytes: thirdPng(), mime: "image/png", filename: "rhea.png" });

    const [ev] = await db
      .insert(schema.events)
      .values({
        slug: "annual-conference",
        title: "Annual Conference",
        startsAt: new Date("2026-11-01T09:30:00Z"),
        imageId: promo.id,
        // 🛑 A FREE-TEXT GUEST'S HEADSHOT IS INSIDE JSONB AND HAS NO FOREIGN
        // KEY, and the other two have one that blanks the picture rather than
        // refusing (ON DELETE SET NULL). All three have nothing but the usage
        // scan, which is exactly why it is tested.
        speakers: [{ name: "Ada Nkemelu", bio: "Psychotherapist.", imageId: headshot.id }],
      })
      .returning({ id: schema.events.id });
    // A guest speaker with a person: their headshot is on their row.
    const [rhea] = await db.insert(schema.members).values({ email: "rhea@example.org", firstName: "Rhea", lastName: "Adebanjo" }).returning({ id: schema.members.id });
    await db.insert(schema.eventPeople).values({ eventId: ev!.id, memberId: rhea!.id, role: "speaker", position: 0, name: "Dr Rhea Adebanjo", bio: "", imageId: guestHeadshot.id });

    await expect(media.deleteFile(editor, promo.id)).rejects.toThrow(/\/events\/annual-conference/);
    await expect(media.deleteFile(editor, headshot.id)).rejects.toThrow(/\/events\/annual-conference/);
    await expect(media.deleteFile(editor, guestHeadshot.id)).rejects.toThrow(/\/events\/annual-conference/);

    // And the Files screen says so too, so nobody reaches the refusal by
    // surprise: "Not used" is the cleanup view and it has to be honest.
    const listed = await media.listFiles(editor);
    expect(listed.find((f) => f.id === promo.id)!.usedOn).toEqual(["/events/annual-conference"]);
    expect(listed.find((f) => f.id === headshot.id)!.usedOn).toEqual(["/events/annual-conference"]);
    expect(listed.find((f) => f.id === guestHeadshot.id)!.usedOn).toEqual(["/events/annual-conference"]);

    // Once the event lets go of them, the pictures are deletable again.
    await db.update(schema.events).set({ imageId: null, speakers: [] }).where(eq(schema.events.slug, "annual-conference"));
    await db.update(schema.eventPeople).set({ imageId: null }).where(eq(schema.eventPeople.eventId, ev!.id));
    await media.deleteFile(editor, promo.id);
    await media.deleteFile(editor, headshot.id);
    await media.deleteFile(editor, guestHeadshot.id);
    expect(await media.listImages(editor)).toHaveLength(0);
  });

  // ── What still speaks in images and documents ─────────────────────────────

  it("still answers the public renderer's question, with a folder standing in for a category", async () => {
    // A `documents` block names a category, and a category is a folder name.
    const folder = await media.ensureFolder(editor, media.folderNameForCategory("policy"));
    await aPdf("Code of Ethics", folder.id);
    // Idempotent: a second call finds the same folder rather than minting one.
    expect((await media.ensureFolder(editor, media.folderNameForCategory("policy"))).id).toBe(folder.id);

    expect((await media.listDocuments("policy")).map((d) => d.title)).toEqual(["Code of Ethics"]);
    expect(await media.listDocuments("accounts")).toHaveLength(0);
    // The public read takes no actor: a published policy is published.
    expect((await media.listDocuments()).map((d) => d.title)).toEqual(["Code of Ethics"]);
    // And a picture is not a document, whatever folder it is in.
    await media.uploadFile(editor, { bytes: png(), mime: "image/png", filename: "c.png", folderId: folder.id });
    expect(await media.listDocuments()).toHaveLength(1);
    expect(await media.listImages(editor)).toHaveLength(1);
  });

  // ── Covers ────────────────────────────────────────────────────────────────
  //
  // A document can point at a picture in this same library, so the Hermeneutic
  // Circular archive can be scanned by its covers rather than read as 26 dates.
  //
  // 🛑 EVERY TEST HERE ARRANGES ITS OWN DATA, both with a cover and without.
  // "Has no cover" is the normal state for this library — policies and forms
  // will never have one — so it is the case most likely to break and least
  // likely to be noticed, and it is not left to whatever a seed happens to hold.

  it("carries the cover on the row, resolved, once one is set", async () => {
    const issues = await media.ensureFolder(editor, "Back issues");
    const covers = await media.ensureFolder(editor, "Covers");
    const issue = await aPdf("April 2019", issues.id);
    const picture = await media.uploadFile(editor, {
      bytes: png(),
      mime: "image/png",
      filename: "HC-2019-April.png",
      title: "Newsletter April 2019 cover",
      alt: "Cover of the April 2019 Newsletter",
      folderId: covers.id,
    });

    const updated = await media.updateFile(editor, issue.id, { coverFileId: picture.id });
    expect(updated.cover?.id).toBe(picture.id);
    // Resolved, not just an id: the renderer needs a URL and a description
    // without a second fetch per row.
    expect(updated.cover?.url).toBe(picture.url);
    expect(updated.cover?.alt).toBe("Cover of the April 2019 Newsletter");

    // 🛑 THE COVER IS IN A DIFFERENT FOLDER FROM THE DOCUMENT, deliberately —
    // that is how the archive is arranged, so that a documents list recursing
    // into subfolders does not list the covers as issues. A listing filtered to
    // the issues folder therefore contains none of the pictures, and the cover
    // still has to resolve.
    const listed = await media.listFiles(editor, { folderId: issues.id });
    expect(listed).toHaveLength(1);
    expect(listed[0]!.cover?.url).toBe(picture.url);
  });

  it("refuses a cover that is not a picture, and refuses a file as its own cover", async () => {
    const doc = await aPdf("April 2019");
    const otherDoc = await media.uploadFile(editor, { bytes: otherPdf(), mime: "application/pdf", filename: "b.pdf", title: "October 2019" });

    // Nothing downstream re-checks this: a cover is rendered as an image
    // wherever it appears, so a PDF here would put a broken image on the
    // archive — worse than the date-only row it replaced.
    await expect(media.updateFile(editor, doc.id, { coverFileId: otherDoc.id })).rejects.toThrow(/has to be a picture/i);
    await expect(media.updateFile(editor, doc.id, { coverFileId: doc.id })).rejects.toThrow(/its own cover/i);
    await expect(media.updateFile(editor, doc.id, { coverFileId: "00000000-0000-0000-0000-0000000000ff" })).rejects.toThrow(/no longer exists/i);

    // None of the refusals left a cover behind.
    expect((await media.listFiles(editor, {})).find((f) => f.id === doc.id)?.cover).toBeNull();
  });

  it("refuses to delete a picture that is in use as a cover, and names what it covers", async () => {
    // 🛑 THE DATABASE WOULD NOT STOP THIS. The FK is ON DELETE SET NULL, so the
    // delete succeeds and quietly blanks the cover — the same silent hole the
    // "on a page" check exists to refuse.
    const doc = await aPdf("April 2019");
    const picture = await media.uploadFile(editor, { bytes: png(), mime: "image/png", filename: "c.png", title: "A cover" });
    await media.updateFile(editor, doc.id, { coverFileId: picture.id });

    await expect(media.deleteFile(editor, picture.id)).rejects.toThrow(/cover for .*April 2019/i);

    // Still there, still linked, and its bytes still serve.
    expect((await media.listFiles(editor, {})).find((f) => f.id === doc.id)?.cover?.id).toBe(picture.id);
    expect(await media.getFileForServing(picture.id)).not.toBeNull();

    // Clearing the cover releases it.
    await media.updateFile(editor, doc.id, { coverFileId: null });
    await media.deleteFile(editor, picture.id);
    expect((await media.listFiles(editor, {})).find((f) => f.id === picture.id)).toBeUndefined();
  });
});
