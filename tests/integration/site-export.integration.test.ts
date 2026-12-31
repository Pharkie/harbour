import { inflateRawSync } from "node:zlib";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const stored = new Map<string, Uint8Array>();
vi.mock("../../src/services/storage.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/storage.js")>();
  return { ...actual, getObject: async (key: string) => stored.get(key) ?? null };
});

const hasDb = await testDbAvailable();

/**
 * The website export is the off-ramp docs/website-editing.md promises: the
 * whole site as files, readable with no Harbour. Page content lives in one
 * `body`, and an export that rendered the older `blocks` model instead would
 * leave every page in the zip a heading with nothing under it. These read the
 * REAL zip bytes back, so the export cannot silently go empty on either model.
 */

/** Minimal read side of lib/zip.ts: local file headers, stored or deflated. */
function readZip(bytes: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at + 30 <= bytes.length && view.getUint32(at, true) === 0x04034b50) {
    const method = view.getUint16(at + 8, true);
    const compressed = view.getUint32(at + 18, true);
    const nameLen = view.getUint16(at + 26, true);
    const extraLen = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + nameLen));
    const dataStart = at + 30 + nameLen + extraLen;
    const raw = bytes.subarray(dataStart, dataStart + compressed);
    expect(out.has(name), `duplicate ZIP entry ${name}`).toBe(false);
    out.set(name, new TextDecoder().decode(method === 8 ? inflateRawSync(raw) : raw));
    at = dataStart + compressed;
  }
  return out;
}

describe.skipIf(!hasDb)("website export (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let pages: typeof import("../../src/services/site-pages.js");
  let exporter: typeof import("../../src/services/site-export.js");

  const editorId = "00000000-0000-0000-0000-0000000000e1";
  const editor = { id: editorId, role: "website_editor" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    pages = await import("../../src/services/site-pages.js");
    exporter = await import("../../src/services/site-export.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    stored.clear();
    await resetDb();
    await db.insert(schema.members).values({ id: editorId, email: "editor@example.com", firstName: "Ed", lastName: "Itor" });
  });

  it("a page's words are in the zip, with internal links pointing at sibling files", async () => {
    const target = await pages.createPage(editor, { slug: "history", title: "History", heading: "Our history" });
    await pages.publishPage(editor, target.id);
    const page = await pages.createPage(editor, { slug: "about-export", title: "About", heading: "About the Society" });
    await pages.saveDraft(editor, page.id, {
      content: {
        title: "About",
        heading: "About the Society",
        description: "",
        body: `<p>Founded in 1988.</p><p><a href="#" data-page-id="${target.id}">Read the history</a></p>`,
        fields: {},
      },
    });
    await pages.publishPage(editor, page.id);

    const files = readZip((await exporter.exportWebsite(editor)).bytes);
    const html = files.get("pages/about-export.html");
    expect(html).toContain("Founded in 1988.");
    expect(html).toContain('href="./history.html"');
    expect(files.get("pages/history.html")).toContain("Our history");
  });

  it("keeps colliding media distinct and rewrites each page link to its own exported bytes", async () => {
    const [privateFolder] = await db.insert(schema.siteFolders).values({ name: "Members only", membersOnly: true }).returning();
    const fixtures = [
      { filename: "photo.png", contentType: "image/png", exported: "images/photo.png" },
      { filename: "photo.png", contentType: "image/png", exported: "images/photo-3.png" },
      { filename: "photo-2.png", contentType: "image/png", exported: "images/photo-2.png" },
      { filename: "Photo.png", contentType: "image/png", exported: "images/Photo-4.png" },
      { filename: "policies/guide.pdf", contentType: "application/pdf", exported: "files/policies-guide.pdf" },
      { filename: "policies-guide.pdf", contentType: "application/pdf", exported: "files/policies-guide-3.pdf" },
      { filename: "policies-guide-2.pdf", contentType: "application/pdf", exported: "files/policies-guide-2.pdf" },
      { filename: "policies-guide.pdf", contentType: "application/pdf", exported: "files/policies-guide-4.pdf" },
      { filename: "Café # notes.pdf", contentType: "application/pdf", exported: "files/Cafe # notes.pdf" },
      { filename: "Cafe\u0301 # notes.pdf", contentType: "application/pdf", exported: "files/Cafe # notes-2.pdf" },
      { filename: "photo.png", contentType: "application/pdf", exported: "files/photo.png" },
      { filename: "photo.png", contentType: "image/png", exported: null, folderId: privateFolder!.id },
    ];
    const media = fixtures.map((fixture, index) => ({
      ...fixture,
      id: `00000000-0000-4000-8000-000000000${String(index).padStart(3, "0")}`,
      title: "Same title",
      storageKey: `synthetic/site-export/${index}`,
      bytes: `synthetic ${index}`,
    }));
    // Insert in reverse order so deterministic name allocation depends on the
    // stable ID tie-breaker rather than the database's insertion order.
    await db.insert(schema.siteFiles).values(media.map((file) => ({
      id: file.id,
      filename: file.filename,
      contentType: file.contentType,
      title: file.title,
      storageKey: file.storageKey,
      sizeBytes: file.bytes.length,
      folderId: file.folderId,
    })).reverse());
    for (const file of media) stored.set(file.storageKey, new TextEncoder().encode(file.bytes));
    const page = await pages.createPage(editor, { slug: "media-export", title: "Media", heading: "Media" });
    const body = media.map((file) => file.contentType.startsWith("image/")
      ? `<p><img src="/api/website/image/${file.id}" alt="${file.bytes}"></p>`
      : `<p><a href="/api/website/document/${file.id}">${file.bytes}</a></p>`).join("");
    await pages.saveDraft(editor, page.id, { content: { title: "Media", heading: "Media", description: "", body, fields: {} } });
    await pages.publishPage(editor, page.id);

    const now = new Date("2026-01-01T00:00:00Z");
    const files = readZip((await exporter.exportWebsite(editor, now)).bytes);
    const html = files.get("pages/media-export.html") ?? "";
    const mediaNames = [...files.keys()].filter((name) => name.startsWith("images/") || name.startsWith("files/"));
    expect(mediaNames).toHaveLength(media.length - 1);
    expect(new Set(mediaNames.map((name) => name.normalize("NFC").toLowerCase())).size).toBe(mediaNames.length);
    for (const file of media) {
      if (file.exported === null) {
        expect([...files.values()]).not.toContain(file.bytes);
        expect(html).toContain(`/api/website/image/${file.id}`);
        continue;
      }
      expect(files.get(file.exported)).toBe(file.bytes);
      const href = file.exported.split("/").map(encodeURIComponent).join("/");
      if (file.contentType.startsWith("image/")) {
        expect(html).toContain(`src="../${href}" alt="${file.bytes}"`);
      } else {
        expect(html).toContain(`href="../${href}">${file.bytes}</a>`);
      }
    }
    const again = readZip((await exporter.exportWebsite(editor, now)).bytes);
    expect(again).toEqual(files);
  });

  /**
   * 🛑 A FIELD PAGE IS NOT A PAGE. The homepage's row has slug = "" and no body:
   * `/` is a code route and the Society owns its SENTENCES, as fields. Exported
   * through the page path it became `pages/.html` — an empty shell, and a
   * dotfile, because the slug is empty. Renaming it `index.html` was worse: a
   * blank page at the exact filename a browser opens when you point it at the
   * folder. It is skipped, its words go to `fields.md`, and a link to `/` keeps
   * its live address because no file in the zip renders that page.
   *
   * Inserted directly because `createPage` rejects an empty slug: the row comes
   * from migration 20260822T230018, not from the editor.
   */
  it("skips the homepage's field row, carries its words in fields.md, and leaves links to / alone", async () => {
    const home = {
      title: "Example Society",
      heading: "Home",
      description: "",
      body: "",
      fields: { heroHeading: "A headline the Society typed." },
    };
    await db.insert(schema.sitePages).values({ slug: "", draft: home, published: home, publishedAt: new Date() });

    const page = await pages.createPage(editor, { slug: "links-home", title: "Links", heading: "Links" });
    await pages.saveDraft(editor, page.id, {
      content: { title: "Links", heading: "Links", description: "", body: '<p><a href="/">Home</a></p>', fields: {} },
    });
    await pages.publishPage(editor, page.id);

    const files = readZip((await exporter.exportWebsite(editor)).bytes);
    const names = [...files.keys()];
    expect(names).not.toContain("pages/.html");
    expect(names).not.toContain("pages/index.html");

    // The words are the thing that was actually missing from the archive.
    const fields = files.get("fields.md") ?? "";
    expect(fields).toContain("A headline the Society typed.");
    // An untouched field falls back to the copy the page ships with, which is
    // what the site shows — so the archive carries the live wording either way.
    expect(fields).toContain("We provide a forum for the expression of views");

    // No file renders the homepage, so the link keeps pointing at the live site.
    expect(files.get("pages/links-home.html")).toContain('href="/"');
  });
});
