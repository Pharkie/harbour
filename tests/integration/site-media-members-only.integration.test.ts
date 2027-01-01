import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 Set BEFORE services/storage.ts is imported: it reads STORAGE_DIR once, at
// module load, and defaults to /data/uploads — the container's path, which does
// not exist on a developer's machine. Same guard as the sibling media suite.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-members-only-"));

const hasDb = await testDbAvailable();

const pdf = (marker: string): Uint8Array =>
  new TextEncoder().encode(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Note (${marker}) >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`);

/**
 * A members-only folder in the Files library — the thing that keeps thirteen
 * years of the newsletter from being public.
 *
 * Every case here fails SILENTLY in production if it regresses. A file that
 * stops being protected serves exactly as it did before, to everyone; a file
 * that starts being protected wrongly redirects a member to sign in when they
 * already are. Neither raises anything.
 */
describe.skipIf(!hasDb)("members-only folders (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let media: typeof import("../../src/services/site-media.js");

  const editorId = "00000000-0000-0000-0000-0000000000e1";
  const editor = { id: editorId, role: "website_editor" as const };
  const activeId = "00000000-0000-0000-0000-0000000000e2";
  const lapsedId = "00000000-0000-0000-0000-0000000000e3";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    media = await import("../../src/services/site-media.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: editorId, email: "editor@example.com", firstName: "Ed", lastName: "Itor" },
      { id: activeId, email: "active@example.com", firstName: "Ada", lastName: "Active" },
      { id: lapsedId, email: "lapsed@example.com", firstName: "Len", lastName: "Lapsed" },
    ]);
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "members-only-test", name: "Full", pricePennies: 0, billingInterval: "" })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values([
      { memberId: activeId, tierId: tier!.id, status: "active" },
      // 🛑 The case the whole gate exists for. A lapsed member is SIGNED IN,
      // has a row, and must not be able to read the archive — the same test the
      // journal paywall and the event recordings already apply.
      { memberId: lapsedId, tierId: tier!.id, status: "cancelled" },
    ]);
  });

  const protectedFolder = () => media.ensureFolderById(editor, { id: "11111111-2222-3333-4444-555555555555", name: "Back issues", membersOnly: true });

  it("marks a file in a members-only folder, and leaves an ordinary one alone", async () => {
    const locked = await protectedFolder();
    const open = await media.ensureFolder(editor, "Policies");

    const issue = await media.uploadFile(editor, { bytes: pdf("issue"), mime: "application/pdf", filename: "a.pdf", title: "April 2019", folderId: locked.id });
    const policy = await media.uploadFile(editor, { bytes: pdf("policy"), mime: "application/pdf", filename: "b.pdf", title: "Ethics", folderId: open.id });

    expect((await media.getFileMetaForServing(issue.id))?.membersOnly).toBe(true);
    expect((await media.getFileMetaForServing(policy.id))?.membersOnly).toBe(false);
  });

  it("protects a SUBFOLDER's files too, without the subfolder being marked", async () => {
    // 🛑 THE HOLE THIS CLOSES. A documents list recurses into subfolders, so
    // somebody tidying the archive into "2012–2019" would publish half of it —
    // no error, no visible change on the page, thirteen years of a paid
    // magazine quietly open to anyone.
    const locked = await protectedFolder();
    const inner = await media.createFolder(editor, { name: "2012 to 2019", parentId: locked.id });
    expect(inner.membersOnly).toBe(false);

    const issue = await media.uploadFile(editor, { bytes: pdf("old"), mime: "application/pdf", filename: "c.pdf", title: "April 2012", folderId: inner.id });
    expect((await media.getFileMetaForServing(issue.id))?.membersOnly).toBe(true);

    // And the admin can say WHY it cannot be switched off here.
    const listed = (await media.listFolders(editor)).find((f) => f.id === inner.id);
    expect(listed).toMatchObject({ membersOnly: false, membersOnlyInherited: true });
  });

  it("protects files MOVED into the folder, and releases ones moved out", async () => {
    // Inheritance is resolved at read time rather than stored, so a move needs
    // no fixing up. A stored copy is what would go stale here.
    const locked = await protectedFolder();
    const open = await media.ensureFolder(editor, "Policies");
    const file = await media.uploadFile(editor, { bytes: pdf("moving"), mime: "application/pdf", filename: "d.pdf", title: "Wanderer", folderId: open.id });
    expect((await media.getFileMetaForServing(file.id))?.membersOnly).toBe(false);

    await media.updateFile(editor, file.id, { folderId: locked.id });
    expect((await media.getFileMetaForServing(file.id))?.membersOnly).toBe(true);

    await media.updateFile(editor, file.id, { folderId: open.id });
    expect((await media.getFileMetaForServing(file.id))?.membersOnly).toBe(false);
  });

  it("follows the switch being turned on and off afterwards", async () => {
    const folder = await media.ensureFolder(editor, "Back issues");
    const file = await media.uploadFile(editor, { bytes: pdf("toggle"), mime: "application/pdf", filename: "e.pdf", title: "October 2017", folderId: folder.id });
    expect((await media.getFileMetaForServing(file.id))?.membersOnly).toBe(false);

    await media.setFolderMembersOnly(editor, folder.id, true);
    expect((await media.getFileMetaForServing(file.id))?.membersOnly).toBe(true);

    await media.setFolderMembersOnly(editor, folder.id, false);
    expect((await media.getFileMetaForServing(file.id))?.membersOnly).toBe(false);
  });

  it("leaves an UNFILED file public — it has no folder to inherit from", async () => {
    await protectedFolder();
    const loose = await media.uploadFile(editor, { bytes: pdf("loose"), mime: "application/pdf", filename: "f.pdf", title: "Stray" });
    expect((await media.getFileMetaForServing(loose.id))?.membersOnly).toBe(false);
  });

  /**
   * 🛑 THE PICTURE ADDRESS IS A SECOND DOOR TO THE SAME FILES.
   *
   * `/api/website/image/<id>` and `/api/website/document/<id>` are two names for
   * one `site_files` lookup, so both must ask about members. Otherwise swapping
   * `document` for `image` in a newsletter link downloads it signed
   * out, marked `public` for a year so any shared cache could keep it.
   *
   * These drive both route handlers and assert they give the SAME answer.
   */
  describe("the picture address refuses what the document address refuses", () => {
    type Actor = { id: string; role: "member" | "website_editor" } | null;
    const ctx = (id: string, actor: Actor, path: "image" | "document") => ({
      params: { id },
      url: new URL(`http://localhost/api/website/${path}/${id}`),
      request: new Request(`http://localhost/api/website/${path}/${id}`, { headers: { referer: "http://localhost/hermeneutic-circular" } }),
      locals: { actor },
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
    });
    const open = async (id: string, actor: Actor, path: "image" | "document") => {
      const route = path === "image" ? await import("../../src/pages/api/website/image/[id].js") : await import("../../src/pages/api/website/document/[id].js");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      return route.GET(ctx(id, actor, path) as any);
    };

    const png = () => new Uint8Array(readFileSync(new URL("../../public/apple-touch-icon.png", import.meta.url)));

    it("a document asked for as a picture is sent on to its own address, whoever asks", async () => {
      const locked = await protectedFolder();
      const folder = await media.ensureFolder(editor, "Policies");
      for (const folderId of [locked.id, folder.id]) {
        const doc = await media.uploadFile(editor, { bytes: pdf(`circular ${folderId}`), mime: "application/pdf", filename: "hc.pdf", title: "April 2019", folderId });
        for (const actor of [null, { id: lapsedId, role: "member" as const }, { id: activeId, role: "member" as const }]) {
          const res = await open(doc.id, actor, "image");
          expect(res.status).toBe(302);
          expect(res.headers.get("location")).toBe(`/api/website/document/${doc.id}`);
          expect(await res.text()).toBe("");
        }
      }
    });

    it("a members-only document or picture is refused at both addresses, signed out or lapsed", async () => {
      const locked = await protectedFolder();
      const doc = await media.uploadFile(editor, { bytes: pdf("circular"), mime: "application/pdf", filename: "hc.pdf", title: "May 2019", folderId: locked.id });
      const picture = await media.uploadFile(editor, { bytes: png(), mime: "image/png", filename: "hall.png", title: "Members' hall", folderId: locked.id });
      for (const actor of [null, { id: lapsedId, role: "member" as const }]) {
        const answers = [await open(doc.id, actor, "document"), await open(picture.id, actor, "document"), await open(picture.id, actor, "image")];
        for (const res of answers) {
          expect(res.status).toBe(303);
          expect(res.headers.get("location")).toBe(answers[0]!.headers.get("location"));
          expect(await res.text()).toBe("");
          expect(res.headers.get("cache-control") ?? "").not.toMatch(/public/);
        }
      }
    });

    it("an active member gets both, never with a public cache header", async () => {
      const locked = await protectedFolder();
      const doc = await media.uploadFile(editor, { bytes: pdf("for-members"), mime: "application/pdf", filename: "hc3.pdf", title: "June 2019", folderId: locked.id });
      const picture = await media.uploadFile(editor, { bytes: png(), mime: "image/png", filename: "hall.png", title: "Members' hall", folderId: locked.id });
      const member = { id: activeId, role: "member" as const };
      const [pdfAnswer, pictureAnswer] = [await open(doc.id, member, "document"), await open(picture.id, member, "image")];
      expect(await pdfAnswer.text()).toContain("for-members");
      for (const res of [pdfAnswer, pictureAnswer]) {
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("private, no-store");
      }
    });

    it("an ordinary picture is public, cached only briefly as its folder may become members only", async () => {
      const folder = await media.ensureFolder(editor, "Pictures");
      const png = new Uint8Array(readFileSync(new URL("../../public/apple-touch-icon.png", import.meta.url)));
      const picture = await media.uploadFile(editor, { bytes: png, mime: "image/png", filename: "hall.png", title: "Kingsley Hall", folderId: folder.id });

      const res = await open(picture.id, null, "image");

      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    });
  });

  describe("who may open one", () => {
    it("lets an ACTIVE member in", async () => {
      expect(await media.canReadMembersOnly({ id: activeId, role: "member" })).toBe(true);
    });

    it("keeps a LAPSED member out, though they are signed in", async () => {
      expect(await media.canReadMembersOnly({ id: lapsedId, role: "member" })).toBe(false);
    });

    it("keeps a signed-out visitor out", async () => {
      expect(await media.canReadMembersOnly(null)).toBe(false);
    });

    it("lets staff who edit the site in", async () => {
      // website:read, not "any role that isn't member" — somebody has to be
      // able to open what they have just filed.
      expect(await media.canReadMembersOnly(editor)).toBe(true);
    });

    it("keeps out a signed-in account with no membership row at all", async () => {
      const strayId = "00000000-0000-0000-0000-0000000000e4";
      await db.insert(schema.members).values({ id: strayId, email: "stray@example.com", firstName: "S", lastName: "T" });
      expect(await media.canReadMembersOnly({ id: strayId, role: "member" })).toBe(false);
    });
  });

  it("keeps members-only files OUT of the website export zip", async () => {
    // 🛑 SIZE BEFORE PRIVACY. The export reads every file's bytes into memory
    // and builds one Uint8Array from them — fine for fifteen small PDFs, half a
    // gigabyte once the 264 MB magazine archive is in the library. Somebody
    // clicking Export should not be able to take the box down from a screen
    // that gives no hint of it. Nothing is lost: the archive is in the nightly
    // backup, which is the real off-ramp.
    const exports_ = await import("../../src/services/site-export.js");
    const locked = await protectedFolder();
    const open = await media.ensureFolder(editor, "Policies");
    await media.uploadFile(editor, { bytes: pdf("secret"), mime: "application/pdf", filename: "h.pdf", title: "April 2019", folderId: locked.id });
    await media.uploadFile(editor, { bytes: pdf("public"), mime: "application/pdf", filename: "i.pdf", title: "Code of Ethics", folderId: open.id });

    const { Jimp } = await import("jimp");
    const png = new Uint8Array(await new Jimp({ width: 4, height: 4, color: 0x000000ff }).getBuffer("image/png"));
    await media.uploadFile(editor, { bytes: png, mime: "image/png", filename: "cover.png", title: "Members cover", folderId: locked.id });

    const zip = await exports_.exportWebsite(editor);
    // Filenames live uncompressed in a zip's central directory, so they are
    // readable in the raw bytes — the README is deflated and is not.
    const names = new TextDecoder().decode(zip.bytes);
    expect(names).toContain("code-of-ethics");
    expect(names).not.toContain("april-2019");
    expect(names).not.toContain("images/cover");
    expect(zip.counts.images).toBe(0);
    // The count the caller reports has to agree, or the screen would say it
    // exported two documents while the zip held one.
    expect(zip.counts.files).toBe(1);
  });

  it("still LISTS what it protects — the titles are public, the bytes are not", async () => {
    // Members only to open, list public. A gate that also hid
    // the list would make the archive invisible to search engines and to anyone
    // deciding whether to join.
    const locked = await protectedFolder();
    await media.uploadFile(editor, { bytes: pdf("listed"), mime: "application/pdf", filename: "g.pdf", title: "April 2025", folderId: locked.id });
    const listing = (await media.listPublicFolders([locked.id])).get(locked.id);
    expect(listing?.name).toBe("Back issues");
    expect(listing?.files.map((f) => f.title)).toEqual(["April 2025"]);
  });

  /**
   * The LISTING has to know, or the row on the page cannot say so.
   *
   * Without this the archive would draw "PDF ↓" against every issue — a
   * download affordance for something that answers with a redirect to
   * sign-in, which is misleading.
   *
   * Every case here fails silently. A listing that stops reporting protection
   * renders a page that looks exactly right and lies on every row.
   */
  describe("the listing reports whether opening needs a member", () => {
    it("says so for a protected folder, and not for an ordinary one", async () => {
      const locked = await protectedFolder();
      const open = await media.ensureFolder(editor, "Policies");
      await media.uploadFile(editor, { bytes: pdf("iss"), mime: "application/pdf", filename: "j.pdf", title: "April 2025", folderId: locked.id });
      await media.uploadFile(editor, { bytes: pdf("pol"), mime: "application/pdf", filename: "k.pdf", title: "Code of Ethics", folderId: open.id });

      const listings = await media.listPublicFolders([locked.id, open.id]);
      expect(listings.get(locked.id)?.membersOnly).toBe(true);
      // 🛑 The counterweight, and the reason this component is shared: the
      // policies page must draw what it has always drawn.
      expect(listings.get(open.id)?.membersOnly).toBe(false);
    });

    it("carries the flag DOWN into a subfolder that does not set it", async () => {
      // The same hole `membersOnlyFolderIds` closes at the door, closed on the
      // page: a documents list recurses, so a subfolder reporting `false` would
      // draw thirteen years of the magazine as ordinary downloads while the
      // serving route quietly refused every one of them.
      const locked = await protectedFolder();
      const inner = await media.createFolder(editor, { name: "2012 to 2019", parentId: locked.id });
      await media.uploadFile(editor, { bytes: pdf("old2"), mime: "application/pdf", filename: "l.pdf", title: "April 2012", folderId: inner.id });

      const listing = (await media.listPublicFolders([locked.id])).get(locked.id);
      const sub = listing?.folders.find((f) => f.id === inner.id);
      expect(sub?.files.map((f) => f.title)).toEqual(["April 2012"]);
      expect(sub?.membersOnly).toBe(true);
    });

    it("agrees with the serving route after the switch is thrown", async () => {
      // One resolver behind both, so the label on the row and the answer at the
      // door cannot drift apart.
      const folder = await media.ensureFolder(editor, "Back issues");
      const file = await media.uploadFile(editor, { bytes: pdf("sync"), mime: "application/pdf", filename: "m.pdf", title: "October 2017", folderId: folder.id });
      const reported = async (): Promise<[boolean | undefined, boolean | undefined]> => [
        (await media.listPublicFolders([folder.id])).get(folder.id)?.membersOnly,
        (await media.getFileMetaForServing(file.id))?.membersOnly,
      ];

      expect(await reported()).toEqual([false, false]);
      await media.setFolderMembersOnly(editor, folder.id, true);
      expect(await reported()).toEqual([true, true]);
      await media.setFolderMembersOnly(editor, folder.id, false);
      expect(await reported()).toEqual([false, false]);
    });
  });
});
