import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, like, sql } from "drizzle-orm";

import { parsePageContent } from "../../src/lib/site-blocks.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Editable content pages. The boundary these enforce is docs/website-editing.md:
// if a page is here the Society can change it, and if it isn't, it's a developer job.
describe.skipIf(!hasDb)("website pages (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let pages: typeof import("../../src/services/site-pages.js");

  const editorId = "00000000-0000-0000-0000-0000000000e1";
  const editor = { id: editorId, role: "website_editor" as const };

  const content = (over: Partial<import("../../src/lib/site-blocks.js").SitePageContent> = {}) => ({
    title: "Supervision guidance",
    heading: "Supervision guidance",
    description: "",
    body: "<p>One hour a month.</p>",
    ...over,
  });

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    pages = await import("../../src/services/site-pages.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: editorId, email: "editor@example.com", firstName: "Ed", lastName: "Itor" });
  });

  const aPage = (slug = "supervision-guidance") =>
    pages.createPage(editor, { slug, title: "Supervision guidance", heading: "Supervision guidance" });

  it("a new page is a draft, and the public cannot see it", async () => {
    const page = await aPage();
    expect(page.status).toBe("draft");
    expect(await pages.getPublishedPage("supervision-guidance")).toBeNull();
  });

  it("publishing copies the whole draft in one assignment", async () => {
    const page = await aPage();
    await pages.saveDraft(editor, page.id, { content: content() });
    const published = await pages.publishPage(editor, page.id);
    expect(published.status).toBe("published");

    const live = await pages.getPublishedPage("supervision-guidance");
    // Every field, not a subset: a publish that half-applies is the failure the
    // two-snapshot design exists to make impossible. Through parsePageContent
    // on the expected side too, so this compares CONTENT and not which optional
    // keys the fixture happened to write.
    expect(live).toEqual(parsePageContent(content()));
  });

  it("publishes a save just made only if nobody has saved the page since (a key's change of a live page)", async () => {
    const page = await aPage();
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);
    const keySave = await pages.saveDraft(editor, page.id, { content: content({ heading: "The key's heading" }) });
    // An editor saves in between: their draft must not go live as the key's.
    await pages.saveDraft(editor, page.id, { content: content({ heading: "The editor's heading" }) });
    await expect(pages.publishPage(editor, page.id, "draft", keySave.updatedAt)).rejects.toThrow("Somebody saved this page while the change ran, so it was not published");
    expect((await pages.getPublishedPage("supervision-guidance"))?.heading).toBe("Supervision guidance");

    const fresh = await pages.saveDraft(editor, page.id, { content: content({ heading: "The key's heading" }) });
    await pages.publishPage(editor, page.id, "draft", fresh.updatedAt);
    expect((await pages.getPublishedPage("supervision-guidance"))?.heading).toBe("The key's heading");
  });

  it("an edit after publishing changes the draft only, until it is published again", async () => {
    const page = await aPage();
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);

    await pages.saveDraft(editor, page.id, { content: content({ heading: "Supervision guidance (revised)" }) });
    const after = await pages.getPage(editor, page.id);
    expect(after?.status).toBe("changed");
    expect((await pages.getPublishedPage("supervision-guidance"))?.heading).toBe("Supervision guidance");

    await pages.publishPage(editor, page.id);
    expect((await pages.getPublishedPage("supervision-guidance"))?.heading).toBe("Supervision guidance (revised)");
  });

  it("taking a page offline keeps its text, and does not read as a draft", async () => {
    const page = await aPage();
    expect(page.status).toBe("draft");
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);
    const offline = await pages.unpublishPage(editor, page.id);

    // "Taken offline" and "never published" are different facts about a page.
    expect(offline.status).toBe("offline");
    expect(await pages.getPublishedPage("supervision-guidance")).toBeNull();
    expect((await pages.getDraftPage(editor, "supervision-guidance"))?.heading).toBe("Supervision guidance");

    // ...and it goes back up.
    await pages.publishPage(editor, page.id);
    expect((await pages.getPage(editor, page.id))?.status).toBe("published");
  });

  it("🛑 will not unpublish the homepage, whose layout is code and always serves", async () => {
    // Unpublishing it must take it off the site: `/` must not go on serving,
    // with the shipped copy in place of the Society's words.
    const home = await pages.ensureFieldPage(editor, "", { title: "Home", heading: "Home" });
    await expect(pages.unpublishPage(editor, home.id)).rejects.toThrow(/always on the site/);
    expect((await pages.getPage(editor, home.id))?.status).toBe("published");
  });

  it("strips scripting from the body on the way IN, not on the way out", async () => {
    const page = await aPage();
    await pages.saveDraft(editor, page.id, {
      content: content({ body: '<p>Safe</p><script>alert(1)</script><a href="javascript:alert(1)">x</a>' }),
    });
    // Read the COLUMN, not the service's return value: what matters is that the
    // database never holds the payload, because the renderer uses set:html.
    const [row] = await db.select({ draft: schema.sitePages.draft }).from(schema.sitePages).where(eq(schema.sitePages.id, page.id));
    const stored = JSON.stringify(row!.draft);
    expect(stored).not.toContain("<script");
    expect(stored).not.toContain("javascript:");
    expect(stored).toContain("Safe");
  });

  it("refuses a developer page's address", async () => {
    // /contact is a real .astro file — a form, not prose — and Astro gives it
    // priority, so a page saved there would save fine and never appear.
    //
    // This example keeps moving because pages keep becoming editable:
    // /constitution, then /about/history. Pick one that is code because of what
    // it IS, not because nobody has got to it yet.
    await expect(aPage("contact")).rejects.toThrow(/developer page/);
    await expect(aPage("admin/pages")).rejects.toThrow(/developer page/);
    await expect(aPage("events/anything")).rejects.toThrow(/developer page/);
  });

  it("refuses a malformed address and a duplicate one", async () => {
    await expect(aPage("Not A Slug")).rejects.toThrow(/lower-case/);
    await aPage("supervision-guidance");
    await expect(aPage("supervision-guidance")).rejects.toThrow(/already exists/);
  });

  it("lets a page move address, but not onto another page", async () => {
    const first = await aPage("supervision-guidance");
    await aPage("peer-support");
    const moved = await pages.movePage(editor, first.id, "supervision");
    await pages.saveDraft(editor, first.id, { content: content() });
    expect(moved.slug).toBe("supervision");
    await expect(pages.movePage(editor, first.id, "peer-support")).rejects.toThrow(/already exists/);
  });

  it("records publishing in the audit trail, and does NOT record a draft save", async () => {
    // subject_id is a members foreign key, so passing a page id there violates
    // the constraint — and recordAudit swallows it by design, so every website
    // entry would silently vanish.
    const page = await aPage();
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);

    const rows = await db.select().from(schema.auditLog).where(like(schema.auditLog.action, "website.%"));
    const actions = rows.map((r) => r.action).sort();
    expect(actions).toEqual(["website.page_created", "website.page_published"]);
    expect(rows.every((r) => r.subjectLabel === "/supervision-guidance")).toBe(true);
    expect(rows.every((r) => (r.detail as { pageId?: string })?.pageId === page.id)).toBe(true);
  });

  it("records a version on every publish, and never on a draft save", async () => {
    const page = await aPage();
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);
    await pages.saveDraft(editor, page.id, { content: content({ heading: "Revised" }) });
    // Still ONE version: a save is a keystroke, a publish is a decision.
    expect(await pages.listVersions(editor, page.id)).toHaveLength(1);

    await pages.publishPage(editor, page.id);
    const versions = await pages.listVersions(editor, page.id);
    expect(versions).toHaveLength(2);
    expect(versions[0]!.isCurrent).toBe(true);
    expect(versions[1]!.isCurrent).toBe(false);
    // Attribution survives the person: the label is stored, not joined.
    expect(versions[0]!.publishedBy).toBe("Ed Itor");
  });

  it("refuses a save from an editor working off a stale copy", async () => {
    // Two people, one page. Last-write-wins is silent data loss.
    const page = await aPage();
    const opened = await pages.getPage(editor, page.id);
    await pages.saveDraft(editor, page.id, { content: content({ heading: "Theirs" }) });

    await expect(
      pages.saveDraft(editor, page.id, { content: content({ heading: "Mine" }), expectedUpdatedAt: opened!.updatedAt }),
    ).rejects.toThrow(/Somebody else has saved/);
    expect((await pages.getPage(editor, page.id))?.draft.heading).toBe("Theirs");
  });

  it("accepts a millisecond token for a microsecond timestamp and advances it despite a later stored time", async () => {
    const page = await aPage();
    await db.update(schema.sitePages)
      .set({ updatedAt: sql`date_trunc('second', clock_timestamp()) + interval '1 hour 123456 microseconds'` })
      .where(eq(schema.sitePages.id, page.id));
    const opened = (await pages.getPage(editor, page.id))!;
    const saved = await pages.saveDraft(editor, page.id, { content: content({ heading: "Revised" }), expectedUpdatedAt: opened.updatedAt });
    expect(Date.parse(saved.updatedAt)).toBe(Date.parse(opened.updatedAt) + 1);
    const unguarded = await pages.saveDraft(editor, page.id, { content: content({ heading: "Revised again" }) });
    expect(Date.parse(unguarded.updatedAt)).toBe(Date.parse(saved.updatedAt) + 1);
    expect(await pages.getPage(editor, page.id)).toEqual(unguarded);
  });

  it("allows exactly one of two simultaneous saves with the same token", async () => {
    const page = await aPage();
    const opened = (await pages.getPage(editor, page.id))!;
    // Freeze only the application clock to the original token so a save that
    // reused the current millisecond could not pass this test by accident.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(opened.updatedAt) });
    try {
      const results = await Promise.allSettled(["First editor", "Second editor"].map((heading) =>
        pages.saveDraft(editor, page.id, { content: content({ heading }), expectedUpdatedAt: opened.updatedAt }),
      ));
      const successful = results.filter((result) => result.status === "fulfilled");
      const refused = results.filter((result) => result.status === "rejected");
      expect(successful).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0]!.reason).toMatchObject({ message: expect.stringContaining("Somebody else has saved") });
      expect(Date.parse(successful[0]!.value.updatedAt)).toBeGreaterThan(Date.parse(opened.updatedAt));
      expect(await pages.getPage(editor, page.id)).toEqual(successful[0]!.value);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a new page takes an address off an old redirect rather than leaving a lie behind", async () => {
    const first = await aPage("supervision-guidance");
    await pages.saveDraft(editor, first.id, { content: content() });
    await pages.publishPage(editor, first.id);
    await pages.movePage(editor, first.id, "supervision");
    expect(await pages.redirectTargetFor("supervision-guidance")).toBe("supervision");

    // Somebody makes a NEW page at the freed address. The catch-all finds the
    // page before the redirect, so the redirect was already dead — it just went
    // on being listed under the other page as "still forwarding here".
    const second = await aPage("supervision-guidance");
    expect(await pages.listRedirects(editor, first.id)).toEqual([]);
    expect(await pages.redirectTargetFor("supervision-guidance")).toBeNull();
    expect(second.slug).toBe("supervision-guidance");
  });

  it("restores into the DRAFT, leaving the live page alone until it is published", async () => {
    const page = await aPage();
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);
    await pages.saveDraft(editor, page.id, { content: content({ heading: "Revised" }) });
    await pages.publishPage(editor, page.id);

    const [, older] = await pages.listVersions(editor, page.id);
    const restored = await pages.restoreVersion(editor, page.id, older!.id);
    expect(restored.draft.heading).toBe("Supervision guidance");
    // The public has not moved.
    expect((await pages.getPublishedPage("supervision-guidance"))?.heading).toBe("Revised");
    expect(restored.status).toBe("changed");

    // ...and publishing it is what puts it back.
    await pages.publishPage(editor, page.id);
    expect((await pages.getPublishedPage("supervision-guidance"))?.heading).toBe("Supervision guidance");
  });

  it("will not restore another page's version", async () => {
    const a = await aPage("supervision-guidance");
    const b = await aPage("peer-support");
    await pages.saveDraft(editor, a.id, { content: content() });
    await pages.publishPage(editor, a.id);
    const [version] = await pages.listVersions(editor, a.id);
    await expect(pages.restoreVersion(editor, b.id, version!.id)).rejects.toThrow(/no longer exists/);
  });

  it("keeps the old address working when a page moves", async () => {
    // "Links stop working until a redirect is added" was the honest description
    // of the old behaviour, and the answer was to stop making anybody remember.
    const page = await aPage("supervision-guidance");
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);

    await pages.movePage(editor, page.id, "supervision");
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);

    expect(await pages.redirectTargetFor("supervision-guidance")).toBe("supervision");
    expect((await pages.listRedirects(editor, page.id)).map((r) => r.fromSlug)).toEqual(["supervision-guidance"]);
  });

  it("never forwards to a page the public can't see", async () => {
    const page = await aPage("supervision-guidance");
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);
    await pages.movePage(editor, page.id, "supervision");
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);
    await pages.unpublishPage(editor, page.id);
    // A redirect to a 404 is a 404 by a longer route.
    expect(await pages.redirectTargetFor("supervision-guidance")).toBeNull();
  });

  // The cross-page list behind Website → Pages → Redirects. The per-page
  // list answers "what was this page called before"; this answers "does this
  // link still work", which is the question somebody holding an old link has.
  describe("every old address on the site", () => {
    it("🛑 `live` agrees with what the redirect actually does", async () => {
      // The screen prints "still working" off `live`. If that could disagree
      // with redirectTargetFor, the Society would be told an address forwards when
      // a visitor following it gets a 404. Both sides are read here rather than
      // asserted from the same assumption.
      const page = await aPage("supervision-guidance");
      await pages.saveDraft(editor, page.id, { content: content() });
      await pages.publishPage(editor, page.id);
      await pages.movePage(editor, page.id, "supervision");
      await pages.saveDraft(editor, page.id, { content: content() });
      await pages.publishPage(editor, page.id);

      const [before] = await pages.listAllRedirects(editor);
      expect(before!.live).toBe(true);
      expect(await pages.redirectTargetFor("supervision-guidance")).toBe("supervision");

      await pages.unpublishPage(editor, page.id);

      const [after] = await pages.listAllRedirects(editor);
      expect(after!.live).toBe(false);
      expect(await pages.redirectTargetFor("supervision-guidance")).toBeNull();
    });

  });

  it("a link to a page follows it when it moves or is renamed", async () => {
    const target = await aPage("supervision-guidance");
    await pages.saveDraft(editor, target.id, { content: content() });
    await pages.publishPage(editor, target.id);

    const resolved = await pages.resolvePageLinks([target.id]);
    expect(resolved.get(target.id)).toEqual({ slug: "supervision-guidance", heading: "Supervision guidance" });

    await pages.movePage(editor, target.id, "supervision");
    await pages.saveDraft(editor, target.id, { content: content({ heading: "Supervision" }) });
    await pages.publishPage(editor, target.id);
    // The block stored an id, so both the address and the words follow.
    expect(await pages.resolvePageLinks([target.id])).toEqual(new Map([[target.id, { slug: "supervision", heading: "Supervision" }]]));
  });

  it("a link to an unpublished page resolves to nothing, not to a broken link", async () => {
    const target = await aPage();
    await pages.saveDraft(editor, target.id, { content: content() });
    expect(await pages.resolvePageLinks([target.id])).toEqual(new Map());
    expect(await pages.listLinkablePages(editor)).toEqual([]);
  });

  it("will not publish a page with no heading", async () => {
    const page = await aPage();
    await expect(pages.saveDraft(editor, page.id, { content: content({ heading: "  " }) })).rejects.toThrow(/heading/);
  });
});
