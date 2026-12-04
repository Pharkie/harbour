import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { SitePageContent } from "../../src/lib/site-blocks.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * 🛑 A PAGE PUT BACK ON THE SITE COMES BACK AS IT WAS.
 *
 * Publishing a section again must not publish each of its pages from its
 * CURRENT draft, or an edit saved and never published goes live with the
 * section and no version row records it. So every take-off keeps the words
 * that were live (`site_pages.last_published`) and every put-back restores
 * them: the edit stays a draft, shown as Unpublished changes, and the version
 * history still names the live version as current.
 *
 * Driven through the services the Unpublish and Publish controls call:
 * `unpublishPage` and `publishPage` (the row sends `"last-published"`, the
 * editor the draft) for a page section, `setSectionsOffline` for a code
 * section. What each case asserts is what a VISITOR gets
 * (`getPublishedPage`), not only what the row holds.
 */
describe.skipIf(!hasDb)("putting a page back on the site (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let pages: typeof import("../../src/services/site-pages.js");

  const editorId = "00000000-0000-0000-0000-0000000000e1";
  const editor = { id: editorId, role: "website_editor" as const };

  let id: Record<string, string>;

  const LIVE = "The words on the site.";
  const EDIT = "An edit saved and never published.";

  /** Save a draft whose body is `words`, the way the editor's Save does. */
  const saveBody = async (pageId: string, words: string): Promise<void> => {
    const page = (await pages.getPage(editor, pageId))!;
    const content: SitePageContent = { ...page.draft, body: `<p>${words}</p>` };
    await pages.saveDraft(editor, pageId, { content });
  };
  /** What a visitor reads at this address: the body, or null for a 404. */
  const liveBody = async (slug: string): Promise<string | null> => (await pages.getPublishedPage(slug))?.body ?? null;
  const draftBody = async (pageId: string): Promise<string | undefined> => (await pages.getPage(editor, pageId))!.draft.body;
  const statusOf = async (pageId: string) => (await pages.getPage(editor, pageId))!.status;
  const versionsOf = async (pageId: string) => pages.listVersions(editor, pageId);

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    pages = await import("../../src/services/site-pages.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: editorId, email: "put-back@example.com", firstName: "Ed", lastName: "Itor" });

    //   Top menu   About             /about
    //                Governance      /about/governance   ← a section page
    //                  Constitution  /constitution       ← filed under it
    //              Journal           /journal (a route)  ← a code section
    //                Contributors    /for-contributors   ← filed under it
    const page = async (slug: string, heading: string): Promise<string> => {
      const created = await pages.createPage(editor, { slug, title: heading, heading });
      await saveBody(created.id, LIVE);
      await pages.publishPage(editor, created.id);
      return created.id;
    };
    id = {
      about: await page("about", "About"),
      governance: await page("about/governance", "Governance"),
      constitution: await page("constitution", "Constitution"),
      contributors: await page("for-contributors", "Information for contributors"),
    };
    const entry = async (row: typeof schema.siteNavEntries.$inferInsert): Promise<string> =>
      (await db.insert(schema.siteNavEntries).values(row).returning({ id: schema.siteNavEntries.id }))[0]!.id;
    const about = await entry({ root: "menu", parentId: null, position: 0, kind: "page", pageId: id.about, label: "About" });
    const governance = await entry({ root: "menu", parentId: about, position: 0, kind: "page", pageId: id.governance, label: "Governance" });
    await entry({ root: "menu", parentId: governance, position: 0, kind: "page", pageId: id.constitution, label: "Constitution" });
    const journal = await entry({ root: "menu", parentId: null, position: 1, kind: "route", target: "journal", label: "Journal" });
    await entry({ root: "menu", parentId: journal, position: 0, kind: "page", pageId: id.contributors, label: "Information for contributors" });
  });

  // ── A page section ────────────────────────────────────────────────────────

  it("🛑 a section put back from its row brings its pages back as last published, and the edit stays a draft", async () => {
    await saveBody(id.constitution!, EDIT);
    const before = (await db.select().from(schema.sitePages).where(eq(schema.sitePages.id, id.constitution!)))[0]!;

    await pages.unpublishPage(editor, id.governance!);
    expect(await liveBody("constitution")).toBeNull();
    await pages.publishPage(editor, id.governance!, "last-published");

    expect(await liveBody("constitution")).toBe(`<p>${LIVE}</p>`);
    expect(await draftBody(id.constitution!)).toBe(`<p>${EDIT}</p>`);
    expect(await statusOf(id.constitution!)).toBe("changed");
    // Nothing new went on the site, so the publish it was put back from is
    // still the record of when and by whom.
    const after = (await db.select().from(schema.sitePages).where(eq(schema.sitePages.id, id.constitution!)))[0]!;
    expect(after.publishedAt?.toISOString()).toBe(before.publishedAt?.toISOString());
    expect(after.lastPublished).toBeNull();
    expect(after.unpublishedWithPageId).toBeNull();
  });

  it("🛑 the version history stays true: no new row, and the live version is the current one", async () => {
    await saveBody(id.constitution!, EDIT);
    const before = await versionsOf(id.constitution!);
    expect(before).toHaveLength(1);
    expect(before[0]!.isCurrent).toBe(true);

    await pages.unpublishPage(editor, id.governance!);
    expect((await versionsOf(id.constitution!)).some((v) => v.isCurrent)).toBe(false);
    await pages.publishPage(editor, id.governance!, "last-published");

    const after = await versionsOf(id.constitution!);
    expect(after.map((v) => v.id)).toEqual(before.map((v) => v.id));
    expect(after[0]!.isCurrent).toBe(true);
  });

  it("🛑 the editor's Publish puts ITS words on the site, and the pages under it back as they were", async () => {
    // Publish in the editor means the words in the editor, for that page. The
    // pages that come back with it were not on screen, so they keep theirs.
    await saveBody(id.governance!, "Governance, rewritten.");
    await saveBody(id.constitution!, EDIT);
    await pages.unpublishPage(editor, id.governance!);
    await pages.publishPage(editor, id.governance!);
    expect(await liveBody("about/governance")).toBe("<p>Governance, rewritten.</p>");
    expect(await liveBody("constitution")).toBe(`<p>${LIVE}</p>`);
    expect(await statusOf(id.constitution!)).toBe("changed");
    // The editor's publish is a new version; the put-back is not.
    expect(await versionsOf(id.governance!)).toHaveLength(2);
    expect(await versionsOf(id.constitution!)).toHaveLength(1);
  });

  // ── A single page ─────────────────────────────────────────────────────────

  it("🛑 a single page taken off and put back from its row comes back as last published", async () => {
    await saveBody(id.constitution!, EDIT);
    await pages.unpublishPage(editor, id.constitution!);
    expect(await statusOf(id.constitution!)).toBe("offline");
    await pages.publishPage(editor, id.constitution!, "last-published");
    expect(await liveBody("constitution")).toBe(`<p>${LIVE}</p>`);
    expect(await draftBody(id.constitution!)).toBe(`<p>${EDIT}</p>`);
    expect(await statusOf(id.constitution!)).toBe("changed");
    expect(await versionsOf(id.constitution!)).toHaveLength(1);
  });

  it("🛑 an editor open on a page carried off and back can still save it", async () => {
    // `updatedAt` is the editor's conflict token. Carrying a page off with its
    // section must not move it, or whoever had the Constitution open loses their
    // next save to "Somebody else has saved this page" though nobody touched it.
    // Backdated so the test cannot pass on a shared millisecond.
    await db.update(schema.sitePages).set({ updatedAt: new Date("2026-01-01T00:00:00Z") }).where(eq(schema.sitePages.id, id.constitution!));
    const opened = (await pages.getPage(editor, id.constitution!))!;
    await pages.unpublishPage(editor, id.governance!);
    await pages.publishPage(editor, id.governance!, "last-published");
    const content: SitePageContent = { ...opened.draft, body: `<p>${EDIT}</p>` };
    await pages.saveDraft(editor, id.constitution!, { content, expectedUpdatedAt: opened.updatedAt });
    expect(await draftBody(id.constitution!)).toBe(`<p>${EDIT}</p>`);
  });

  // ── A code section ────────────────────────────────────────────────────────

  it("🛑 a code section published again brings its filed pages back as last published", async () => {
    await saveBody(id.contributors!, EDIT);
    await pages.setSectionsOffline(editor, ["journal"]);
    expect(await liveBody("for-contributors")).toBeNull();
    await pages.setSectionsOffline(editor, []);

    expect(await liveBody("for-contributors")).toBe(`<p>${LIVE}</p>`);
    expect(await draftBody(id.contributors!)).toBe(`<p>${EDIT}</p>`);
    expect(await statusOf(id.contributors!)).toBe("changed");
    const versions = await versionsOf(id.contributors!);
    expect(versions).toHaveLength(1);
    expect(versions[0]!.isCurrent).toBe(true);
  });
});
