import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { roleCan, STAFF_ROLES, type StaffRole } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * 🛑 THE JOURNAL'S PAGES ARE THE JOURNAL'S.
 *
 * Website → Pages shows About the journal, Information for contributors and
 * the Editorial board with "Edit in Journal": they are edited under Journal by
 * journal admins, not under Website (ruling of 27 Nov). So on those pages Website
 * or Journal reads and only Journal changes; every other page is Website's.
 * Creating, moving and deleting stay Website's. A superadmin holds both.
 */
describe.skipIf(!hasDb)("the journal's pages (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let pages: typeof import("../../src/services/site-pages.js");

  const websiteId = "00000000-0000-0000-0000-0000000000a1";
  const journalId = "00000000-0000-0000-0000-0000000000a2";
  const website = { id: websiteId, role: "website_editor" as const };
  const journal = { id: journalId, role: "journal_admin" as const };

  let ids: Record<string, string>;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    pages = await import("../../src/services/site-pages.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: websiteId, email: "web@example.com", firstName: "Wen", lastName: "Editor" },
      { id: journalId, email: "journal@example.com", firstName: "Jo", lastName: "Admin" },
    ]);
    ids = {};
    for (const [slug, heading] of [["journal/about", "About the journal"], ["journal/for-contributors", "Information for contributors"], ["about", "About"]] as const) {
      ids[slug] = (await pages.createPage(website, { slug, title: heading, heading })).id;
    }
  });

  it("lists exactly the journal's pages for the Journal admin, and refuses a role with no Journal", async () => {
    const list = await pages.listJournalPages(journal);
    expect(list.map((p) => p.slug)).toEqual(["journal/about", "journal/for-contributors"]);
    await expect(pages.listJournalPages(website)).rejects.toThrow();
  });

  it("lets the Journal admin read, save and publish a journal page", async () => {
    const page = (await pages.getPage(journal, ids["journal/about"]!))!;
    await pages.saveDraft(journal, page.id, { content: { ...page.draft, body: "<p>New words.</p>" } });
    const published = await pages.publishPage(journal, page.id);
    expect(published.status).toBe("published");
    expect((await pages.unpublishPage(journal, page.id)).status).toBe("offline");
  });

  it("refuses the Journal admin every other page, and creating, moving or deleting", async () => {
    await expect(pages.getPage(journal, ids["about"]!)).rejects.toThrow();
    await expect(pages.listPages(journal)).rejects.toThrow();
    await expect(pages.createPage(journal, { slug: "x", title: "X", heading: "X" })).rejects.toThrow();
    await expect(pages.movePage(journal, ids["journal/about"]!, "journal/about-us")).rejects.toThrow();
    await expect(pages.deletePage(journal, ids["journal/about"]!)).rejects.toThrow();
  });

  it("🛑 refuses a Website editor moving or deleting a journal page, in Harbour or through a key, saying why", async () => {
    const id = ids["journal/about"]!;
    const { assertPageDelete, assertPageMove } = await import("../../src/services/agent-website.js");
    const why = (act: string) => `About the journal is one of the journal's own pages. ${act} needs Journal access as well as Website access.`;
    await expect(pages.movePage(website, id, "journal/our-journal")).rejects.toThrow(why("Moving it"));
    await expect(pages.deletePage(website, id)).rejects.toThrow(why("Deleting it"));
    await expect(assertPageMove(website, id, { address: "journal/our-journal" })).rejects.toThrow(why("Moving it"));
    await expect(assertPageDelete(website, id)).rejects.toThrow(why("Deleting it"));
    expect((await pages.getPage(website, id))!.slug).toBe("journal/about");

    // Move to… in the menu changes the address too, the page's own or a parent's.
    const nav = await import("../../src/services/site-nav.js");
    const [about] = await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: null, position: 0, kind: "page", pageId: ids["about"]!, label: "About" }).returning();
    const [entry] = await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: null, position: 1, kind: "page", pageId: id, label: "About the journal" }).returning();
    await expect(nav.moveNavEntry(website, entry!.id, { root: "menu", parentId: about!.id })).rejects.toThrow(why("Moving it"));

    const both = { id: websiteId, role: "superadmin" as const };
    expect((await pages.movePage(both, id, "journal/our-journal")).slug).toBe("journal/our-journal");
  });

  it("🛑 refuses a Website editor taking a journal page off the site, or putting it back, with the page above it", async () => {
    const { assertPageUnpublish } = await import("../../src/services/agent-website.js");
    const both = { id: websiteId, role: "superadmin" as const };
    const why = (act: string) => `About the journal is one of the journal's own pages. ${act} needs Journal access as well as Website access.`;
    const [about, journalPage] = [ids["about"]!, ids["journal/about"]!];
    await pages.publishPage(website, about);
    await pages.publishPage(journal, journalPage);
    const [parent] = await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: null, position: 0, kind: "page", pageId: about, label: "About" }).returning();
    await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: parent!.id, position: 0, kind: "page", pageId: journalPage, label: "About the journal" });

    await expect(pages.unpublishPage(website, about)).rejects.toThrow(why("Taking it off the site"));
    await expect(assertPageUnpublish(website, about)).rejects.toThrow(why("Taking it off the site"));
    await expect(pages.unpublishPage({ ...website, viaKey: { id: "k", name: "k", grants: { website: "edit" } } } as never, about)).rejects.toThrow(/key's owner's role/);
    expect((await pages.getPage(website, journalPage))!.status).toBe("published");

    await pages.unpublishPage(both, about);
    await expect(pages.publishPage(website, about, "last-published")).rejects.toThrow(why("Putting it back on the site"));
    expect((await pages.getPage(website, journalPage))!.status).toBe("offline");
    await pages.publishPage(both, about, "last-published");
    expect((await pages.getPage(website, journalPage))!.status).toBe("published");
  });

  it("gives the Journal admin the link picker through the Journal's own list, not the Website's", async () => {
    await expect(pages.listLinkablePagesForJournal(journal)).resolves.toBeInstanceOf(Array);
    await expect(pages.listLinkablePages(journal)).rejects.toThrow();
    await expect(pages.listLinkablePagesForJournal(website)).rejects.toThrow();
  });

  it("lets a Website editor without Journal read a journal page and change none of it", async () => {
    const page = (await pages.getPage(website, ids["journal/about"]!))!;
    expect(page.slug).toBe("journal/about");
    await expect(pages.saveDraft(website, page.id, { content: { ...page.draft, body: "<p>Nope.</p>" } })).rejects.toMatchObject({ code: "forbidden" });
    await expect(pages.publishPage(website, page.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(pages.unpublishPage(website, page.id)).rejects.toMatchObject({ code: "forbidden" });
    // A superadmin does both.
    const su = { id: websiteId, role: "superadmin" as const };
    await pages.saveDraft(su, page.id, { content: { ...page.draft, body: "<p>Yes.</p>" } });
    expect((await pages.publishPage(su, page.id)).status).toBe("published");
  });

  it("🛑 refuses a Journal admin's Unpublish that would carry a page that is not the journal's", async () => {
    const about = ids["journal/about"]!;
    await pages.publishPage(journal, about);
    const su = { id: websiteId, role: "superadmin" as const };
    await pages.publishPage(su, ids["about"]!);
    // About, a Website page, filed under About the journal in the menu.
    const [parent] = await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: null, position: 0, kind: "page", pageId: about, label: "About the journal" }).returning();
    await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: parent!.id, position: 0, kind: "page", pageId: ids["about"]!, label: "About" });
    (await import("../../src/services/site-nav.js")).invalidateNavCache();
    await expect(pages.unpublishPage(journal, about)).rejects.toMatchObject({ code: "forbidden" });
    const live = async (id: string) => (await pages.getPage(su, id))!.status;
    expect(await live(about)).toBe("published");
    expect(await live(ids["about"]!)).toBe("published");
    // A Website editor's Unpublish of the same page is Website's act, and a
    // Journal admin cannot then put the Website page back with it.
    await pages.unpublishPage(su, about);
    expect(await live(ids["about"]!)).toBe("offline");
    await expect(pages.publishPage(journal, about)).rejects.toMatchObject({ code: "forbidden" });
    expect(await live(ids["about"]!)).toBe("offline");
  });

  it("shows a caller without Website only the published pages that link to a journal page", async () => {
    const su = { id: websiteId, role: "superadmin" as const };
    const about = ids["journal/about"]!;
    const link = `<p><a href="/journal/about" data-page-id="${about}">The journal</a></p>`;
    const live = (await pages.createPage(su, { slug: "live-linker", title: "Live", heading: "Live" })).id;
    const draft = (await pages.createPage(su, { slug: "secret-draft", title: "Draft", heading: "Draft" })).id;
    for (const id of [live, draft]) {
      const p = (await pages.getPage(su, id))!;
      await pages.saveDraft(su, id, { content: { ...p.draft, body: link } });
    }
    await pages.publishPage(su, live);
    expect((await pages.pagesLinkingTo(su, about)).sort()).toEqual(["/live-linker", "/secret-draft"]);
    expect(await pages.pagesLinkingTo(journal, about)).toEqual(["/live-linker"]);
  });

  /**
   * THE STAFF-ACTION SWEEP, ON A JOURNAL PAGE (tests/unit/staff-actions/website.ts
   * classifies these by the sweep's page that names nothing, which answers as a
   * Website page). Every role: refused exactly where the rule says.
   */
  it("gates each page action on a journal page exactly as the rule says, for every role", async () => {
    const id = ids["journal/about"]!;
    const su = { id: websiteId, role: "superadmin" as const };
    const version = async () => (await pages.listVersions(su, id))[0]?.id ?? "00000000-0000-4000-8000-00000000dead";
    await pages.publishPage(su, id);
    const reads: [string, (a: { id: string; role: StaffRole }) => Promise<unknown>][] = [
      ["getPage", (a) => pages.getPage(a, id)],
      ["listVersions", (a) => pages.listVersions(a, id)],
      ["pagesLinkingTo", (a) => pages.pagesLinkingTo(a, id)],
      ["getDraftPage", (a) => pages.getDraftPage(a, "journal/about")],
    ];
    const writes: [string, (a: { id: string; role: StaffRole }) => Promise<unknown>][] = [
      ["saveDraft", async (a) => pages.saveDraft(a, id, { content: (await pages.getPage(su, id))!.draft })],
      ["restoreVersion", async (a) => pages.restoreVersion(a, id, await version())],
      ["unpublishPage", (a) => pages.unpublishPage(a, id)],
      ["publishPage", (a) => pages.publishPage(a, id)],
    ];
    const outcome = async (run: () => Promise<unknown>) => run().then(() => "ok", (e: { code?: string }) => e?.code ?? "threw");
    const wrong: string[] = [];
    for (const role of STAFF_ROLES) {
      const actor = { id: websiteId, role };
      const mayRead = roleCan(role, "website", "read") || roleCan(role, "journal", "read");
      const mayWrite = roleCan(role, "journal", "write");
      for (const [name, run] of reads) if (((await outcome(() => run(actor))) === "forbidden") === mayRead) wrong.push(`${role} ${name}`);
      for (const [name, run] of writes) if (((await outcome(() => run(actor))) === "forbidden") === mayWrite) wrong.push(`${role} ${name}`);
    }
    expect(wrong).toEqual([]);
  });
});
