import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { RailEntry, RailGroup } from "../../src/lib/site-nav.js";
import { dropSnapshot, restoreSnapshot, takeSnapshot, type DbSnapshot } from "./db-snapshot.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * 🛑 THE NAVIGATION DOING THINGS (docs/site-navigation.md, steps 5–7).
 *
 * The tree was seeded at step 2 and read at step 3; nothing could change it
 * from a screen until now. What this covers is the four verbs that arrived with
 * that — reorder a level, hide an entry, move one to another parent, and the
 * top menu's own write — and, in every case, what the PUBLIC SITE reads
 * afterwards rather than what the table holds.
 *
 * The fixture is a small tree of its own rather than the migration's fifty
 * rows: every case here is about a shape (a section with a rail, a group inside
 * it, a footer column), and the real seed's advantage — that it is exactly the
 * site — is `site-nav-entries.integration.test.ts`'s job.
 */
describe.skipIf(!hasDb)("the navigation tree's writes (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let nav: typeof import("../../src/services/site-nav.js");
  let navRead: typeof import("../../src/services/site-nav-read.js");
  let pages: typeof import("../../src/services/site-pages.js");

  const editorId = "00000000-0000-0000-0000-0000000000e1";
  const editor = { id: editorId, role: "website_editor" as const };

  /** Ids of the fixture's entries, by the name they carry. */
  let id: Record<string, string>;
  let tree: DbSnapshot;

  const entry = async (
    name: string,
    row: {
      root: "menu" | "footer";
      parentId: string | null;
      position: number;
      kind: "page" | "route" | "heading";
      pageId?: string;
      target?: string;
      label: string;
    },
  ): Promise<void> => {
    const [written] = await db.insert(schema.siteNavEntries).values(row).returning({ id: schema.siteNavEntries.id });
    id[name] = written!.id;
  };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    nav = await import("../../src/services/site-nav.js");
    navRead = await import("../../src/services/site-nav-read.js");
    pages = await import("../../src/services/site-pages.js");

    await resetDb();
    await db.insert(schema.members).values({ id: editorId, email: "tree-editor@example.com", firstName: "Ed", lastName: "Itor" });

    // Six published pages and the tree the site would draw from them:
    //
    //   Top menu   About            /about              ← a SECTION, with a rail
    //                Governance     /about/governance   ← a group inside it
    //                  Constitution /constitution
    //                  Policies     /about/governance/policies
    //                History        /about/history      ← in the rail, off the site
    //              Journal          /journal (a route)  ← a second section
    //                Read           /journal
    //              Contact          /contact (a route)  ← no children, so no rail
    //   Footer     Privacy          /privacy   ← REQUIRED: footer-only, cannot leave
    //              Donate           /donate    ← an ordinary footer link
    const page = async (slug: string, heading: string, publish = true): Promise<string> => {
      const created = await pages.createPage(editor, { slug, title: heading, heading });
      if (publish) await pages.publishPage(editor, created.id);
      return created.id;
    };
    const about = await page("about", "About");
    const governance = await page("about/governance", "Governance");
    const constitution = await page("constitution", "Constitution");
    const policies = await page("about/governance/policies", "Policy documents");
    const history = await page("about/history", "A short history", false);
    const privacy = await page("privacy", "Privacy");
    const donate = await page("donate", "Donate");

    id = {};
    await entry("about", { root: "menu", parentId: null, position: 0, kind: "page", pageId: about, label: "About" });
    await entry("governance", { root: "menu", parentId: id.about!, position: 0, kind: "page", pageId: governance, label: "Governance" });
    await entry("constitution", { root: "menu", parentId: id.governance!, position: 0, kind: "page", pageId: constitution, label: "Constitution" });
    await entry("policies", { root: "menu", parentId: id.governance!, position: 1, kind: "page", pageId: policies, label: "Policy documents" });
    await entry("history", { root: "menu", parentId: id.about!, position: 1, kind: "page", pageId: history, label: "A short history" });
    await entry("journal", { root: "menu", parentId: null, position: 1, kind: "route", target: "journal", label: "Journal" });
    await entry("read", { root: "menu", parentId: id.journal!, position: 0, kind: "route", target: "journal", label: "Read the journal" });
    await entry("contact", { root: "menu", parentId: null, position: 2, kind: "route", target: "contact", label: "Contact" });
    await entry("privacy", { root: "footer", parentId: null, position: 0, kind: "page", pageId: privacy, label: "Privacy" });
    await entry("donate", { root: "footer", parentId: null, position: 1, kind: "page", pageId: donate, label: "Donate" });
    tree = await takeSnapshot();
  });
  afterAll(async () => {
    await dropSnapshot();
    await resetDb();
  });
  // The tree is built once, through the page editor's own service, and every
  // test starts from a copy of it (tests/integration/db-snapshot.ts).
  beforeEach(async () => restoreSnapshot(tree));

  /** The About rail as the site builds it. */
  const aboutRailEntries = async (): Promise<readonly RailEntry[]> =>
    (await nav.publicSections()).find((s) => s.href === "/about")?.rail ?? [];
  /** The About rail as a visitor reads it, top level only. */
  const aboutRail = async (): Promise<string[]> => (await aboutRailEntries()).map((e) => e.label);
  /** One rail entry's group, or undefined where it is a plain link. A rail
   *  entry is a UNION — a link, or a group whose heading may have lost its
   *  page — so `.items` is not there to reach for. */
  const groupOf = (rail: readonly RailEntry[] | undefined, label: string): RailGroup | undefined => {
    const entry = (rail ?? []).find((e) => e.label === label);
    return entry && "items" in entry ? entry : undefined;
  };
  const menu = async (): Promise<string[]> => (await nav.publicNav()).map((i) => i.label);
  const refusal = async (write: Promise<unknown>): Promise<string> => {
    try {
      await write;
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error("the service accepted it");
  };

  // ── The reader, before anything is changed ────────────────────────────────

  it("reads the top menu off the tree's first level", async () => {
    expect(await menu()).toEqual(["About", "Journal", "Contact"]);
  });

  // ── Reorder ───────────────────────────────────────────────────────────────

  it("puts one level in a new order, and the site follows", async () => {
    expect(await aboutRail()).toEqual(["Governance", "A short history"]);
    await nav.reorderNavLevel(editor, "menu", id.about!, [id.history!, id.governance!]);
    expect(await aboutRail()).toEqual(["A short history", "Governance"]);
  });

  it("🛑 refuses a list that is not exactly that level", async () => {
    // Somebody else adding an entry between the load and the drop would
    // otherwise have theirs silently dropped to position zero.
    expect(await refusal(nav.reorderNavLevel(editor, "menu", id.about!, [id.governance!]))).toMatch(/changed since you opened it/);
    expect(await refusal(nav.reorderNavLevel(editor, "menu", id.about!, [id.governance!, id.governance!]))).toMatch(/changed since you opened it/);
  });

  // ── Out of the navigation ─────────────────────────────────────────────────
  //
  // 🛑 THERE IS NO NAVIGATION-ONLY HIDE: a page's own state and a row's
  // `hidden` flag would be two flags wearing one word, letting a row say
  // "Hidden from the site" and offer "Hide" beside it. Where a page SITS is
  // "Move to…" — and moving it to nowhere is `removeNavEntry`, which is what
  // these assert. Whether it is ON the site is publish and unpublish, below,
  // which never touches the tree.

  const statusOf = async (slug: string) => (await pages.listPages(editor)).find((p) => p.slug === slug)!.status;

  it("🛑 an entry taken out of the navigation leaves the rail, and the page stays on the site", async () => {
    await nav.removeNavEntry(editor, id.constitution!);
    expect(groupOf(await aboutRailEntries(), "Governance")?.items.map((i) => i.label)).toEqual(["Policy documents"]);
    // The page itself is untouched — still published, so still reachable by
    // address, by search and in the sitemap. That is the whole difference
    // between where a page sits and whether it is on the site.
    expect(await statusOf("constitution")).toBe("published");
  });

  // ── The refusal, narrowed to level 0 ──────────────────────────────────────

  it("🛑 unpublishes a TOP-MENU page in one act, and Publish puts back the page, its place and its rail", async () => {
    // Not a refusal ("Move it out of the menu first"), which would be two acts
    // for one intention. The entry keeps its place; the header stops drawing it
    // because the page is off the site.
    const row = (await pages.listPages(editor)).find((p) => p.slug === "about")!;
    await pages.unpublishPage(editor, row.id);
    expect(await menu()).toEqual(["Journal", "Contact"]);
    // Decision 2 still holds from the top: the pages under it went with it…
    expect(await statusOf("about/governance")).toBe("offline");
    expect(await statusOf("constitution")).toBe("offline");
    // …and the tree did not move.
    const level0 = (await nav.listNavTree(editor)).filter((e) => e.root === "menu" && e.parentId === null);
    expect(level0.map((e) => e.slug)).toEqual(["about", "journal", "contact"]);

    await pages.publishPage(editor, row.id);
    expect(await menu()).toEqual(["About", "Journal", "Contact"]);
    expect(await statusOf("constitution")).toBe("published");
    // A page that was off before stays off: the undo restores what the act took.
    expect(await statusOf("about/history")).toBe("draft");
  });

  // ── A section page takes its pages with it ────────────────────────────────
  //
  // Unpublishing /about/governance and leaving the Constitution live would
  // leave a section the site still served through six links whose hub
  // answered 404.

  it("🛑 unpublishing a page unpublishes the pages under it", async () => {
    const governance = (await pages.listPages(editor)).find((p) => p.slug === "about/governance")!;
    await pages.unpublishPage(editor, governance.id);
    expect(await statusOf("about/governance")).toBe("offline");
    expect(await statusOf("constitution")).toBe("offline");
    expect(await statusOf("about/governance/policies")).toBe("offline");
  });

  it("🛑 publishing it again puts back exactly what that act took off", async () => {
    // A short history was already off the site, and it is under About — so
    // About's round trip must leave it exactly where it was. The undo restores
    // what the act took, never more.
    const governance = (await pages.listPages(editor)).find((p) => p.slug === "about/governance")!;
    await pages.unpublishPage(editor, governance.id);
    await pages.publishPage(editor, governance.id);
    expect(await statusOf("about/governance")).toBe("published");
    expect(await statusOf("constitution")).toBe("published");
    expect(await statusOf("about/history")).toBe("draft");
  });

  it("🛑 a page unpublished on its own before the section went stays unpublished", async () => {
    const list = await pages.listPages(editor);
    const governance = list.find((p) => p.slug === "about/governance")!;
    const constitution = list.find((p) => p.slug === "constitution")!;
    await pages.unpublishPage(editor, constitution.id);
    await pages.unpublishPage(editor, governance.id);
    await pages.publishPage(editor, governance.id);
    expect(await statusOf("about/governance")).toBe("published");
    expect(await statusOf("constitution")).toBe("offline");
  });

  it("names the pages that would go, before anything is written", async () => {
    // The same rule the act uses, so the confirmation cannot list one set and
    // the act take another (lib/site-nav.ts, `pageIdsUnderPage`).
    const governance = (await pages.listPages(editor)).find((p) => p.slug === "about/governance")!;
    const under = await pages.pagesUnderPage(governance.id);
    expect(under.map((p) => p.name).sort()).toEqual(["Constitution", "Policy documents"]);
    expect(under.every((p) => p.published)).toBe(true);
  });

  // ── A code section takes the pages filed under it ─────────────────────────
  //
  // Pages filed under the Journal unpublish with the Journal, even though
  // their addresses are not under /journal: unpublishing it must not leave
  // the three Society pages filed under it serving. Filing decides it, as it
  // does for a page section above.

  /** The real site's three, filed under the fixture's Journal at addresses
   *  outside /journal, plus a page filed under one of them. */
  const fileUnderJournal = async (): Promise<Record<string, string>> => {
    const made: Record<string, string> = {};
    const filed = [
      ["aboutJournal", "about/publications/journal", "Existential Analysis Journal", id.journal!],
      ["contributors", "for-contributors", "Information for contributors", id.journal!],
      ["board", "about/publications/editorial-board", "Editorial board & readers' panel", id.journal!],
    ] as const;
    for (const [name, slug, words, parentId] of filed) {
      const created = await pages.createPage(editor, { slug, title: words, heading: words });
      await pages.publishPage(editor, created.id);
      await entry(name, { root: "menu", parentId, position: Object.keys(made).length + 1, kind: "page", pageId: created.id, label: words });
      made[name] = created.id;
    }
    const style = await pages.createPage(editor, { slug: "for-contributors/style", title: "House style", heading: "House style" });
    await pages.publishPage(editor, style.id);
    await entry("style", { root: "menu", parentId: id.contributors!, position: 0, kind: "page", pageId: style.id, label: "House style" });
    made.style = style.id;
    return made;
  };

  it("🛑 unpublishing the Journal takes off every page filed under it, whatever its address", async () => {
    await fileUnderJournal();
    expect(await pages.setSectionsOffline(editor, ["journal"])).toEqual(["journal"]);
    for (const slug of ["about/publications/journal", "for-contributors", "about/publications/editorial-board", "for-contributors/style"]) {
      expect(await statusOf(slug)).toBe("offline");
    }
    // Nothing filed anywhere else moves.
    expect(await statusOf("about")).toBe("published");
    expect(await statusOf("constitution")).toBe("published");
  });

  it("🛑 publishing it again puts back exactly those, and a page unpublished on its own stays off", async () => {
    const made = await fileUnderJournal();
    await pages.unpublishPage(editor, made.board!);
    await pages.setSectionsOffline(editor, ["journal"]);
    expect(await pages.setSectionsOffline(editor, [])).toEqual([]);
    expect(await statusOf("about/publications/journal")).toBe("published");
    expect(await statusOf("for-contributors")).toBe("published");
    expect(await statusOf("for-contributors/style")).toBe("published");
    expect(await statusOf("about/publications/editorial-board")).toBe("offline");
  });

  // ── Delete ────────────────────────────────────────────────────────────────

  it("🛑 deleting a hub page leaves its children in the rail, under a heading", async () => {
    // `releasePageFromNav` has turned the entry into a heading since it landed,
    // and its comment promised the Constitution and the policies survive it.
    // They did not: `publicSections` skipped a slugless entry with `continue`
    // BEFORE it read the children, so deleting /about/governance took six pages
    // off the About rail of the real site with nothing said and nothing logged.
    const row = (await pages.listPages(editor)).find((p) => p.slug === "about/governance")!;
    await pages.deletePage(editor, row.id);

    expect(await aboutRail()).toEqual(["Governance", "A short history"]);
    const section = (await nav.publicSections()).find((s) => s.href === "/about")!;
    const governance = groupOf(section.rail, "Governance");
    // No address — the page it named is gone, so the heading is words. The rail
    // draws it as muted text (SectionSidebar.astro), the shape the footer's own
    // columns have always had.
    expect(governance?.href).toBeUndefined();
    expect(governance?.items.map((i) => i.href)).toEqual(["/constitution", "/about/governance/policies"]);
    // And the section does not claim the address it lost, while keeping the
    // two its children hold.
    expect(section.paths).not.toContain("/about/governance");
    expect(section.paths).toEqual(expect.arrayContaining(["/about", "/constitution", "/about/governance/policies"]));
  });

  // ── Move ──────────────────────────────────────────────────────────────────

  it("🛑 moves an entry to another section, carries its children, and the addresses follow", async () => {
    await nav.moveNavEntry(editor, id.governance!, { root: "menu", parentId: id.journal! });

    expect(await aboutRail()).toEqual(["A short history"]);
    const journal = (await nav.publicSections()).find((s) => s.href === "/journal");
    expect(journal?.rail.map((e) => e.label)).toEqual(["Read the journal", "Governance"]);
    // 🛑 AND THE ADDRESSES MOVED WITH THEM: each page lives where it sits,
    // keeping its own last part — /constitution included, whose address was
    // never under Governance's.
    expect(groupOf(journal?.rail, "Governance")?.href).toBe("/journal/governance");
    expect(groupOf(journal?.rail, "Governance")?.items.map((i) => i.href)).toEqual(["/journal/governance/constitution", "/journal/governance/policies"]);
    // Every old address forwards to the page that left it.
    expect(await pages.redirectTargetFor("about/governance")).toBe("journal/governance");
    expect(await pages.redirectTargetFor("constitution")).toBe("journal/governance/constitution");
    expect(await pages.redirectTargetFor("about/governance/policies")).toBe("journal/governance/policies");
  });

  it("🛑 refuses to carry a branch into the footer, which draws nothing under a link", async () => {
    // Governance is two levels tall, and the footer is one list of pages, so
    // what is under it has to go somewhere first.
    expect(await refusal(nav.moveNavEntry(editor, id.governance!, { root: "footer", parentId: null }))).toMatch(/one list of pages/);
  });

  it("🛑 refuses a cycle", async () => {
    expect(await refusal(nav.moveNavEntry(editor, id.governance!, { root: "menu", parentId: id.constitution! }))).toMatch(/inside itself/);
    expect(await refusal(nav.moveNavEntry(editor, id.about!, { root: "menu", parentId: id.about! }))).toMatch(/inside itself/);
  });

  it("🛑 refuses a move that would nest deeper than the rail can draw", async () => {
    // About is three levels tall on its own, so anywhere but the first level
    // would make four — and the fourth would be stored, invisible, and
    // impossible to find again.
    expect(await refusal(nav.moveNavEntry(editor, id.about!, { root: "menu", parentId: id.journal! }))).toMatch(/3 levels of navigation/);
  });

  it("🛑 refuses to file anything under a code route inside a section, which is a link and not a place", async () => {
    // "Read the journal" and "All issues" are not offered by Move to…; this is
    // the guard.
    expect(await refusal(nav.moveNavEntry(editor, id.history!, { root: "menu", parentId: id.read! }))).toMatch(
      /Nothing can go under “Read the journal”/,
    );
    const constitution = (await pages.listPages(editor)).find((p) => p.slug === "constitution")!;
    expect(await refusal(nav.addNavEntry(editor, { root: "menu", parentId: id.read! }, { pageId: constitution.id }))).toMatch(
      /Nothing can go under “Read the journal”/,
    );
    const tree = await nav.listNavTree(editor);
    expect(tree.find((e) => e.id === id.history)?.parentId).toBe(id.about);
    expect(tree.filter((e) => e.parentId === id.read)).toEqual([]);
  });

  // ── The top menu's own write ──────────────────────────────────────────────

  it("🛑 refuses to drop a SECTION from the menu, because its rail would go with it", async () => {
    // `setNav` replaces the whole list, and `on delete cascade` would take
    // About's rail with the level-0 row, and there is no hidden state to keep
    // it in — so the honest answer is no, and the act that does work is
    // "Move to…" on the row.
    expect(await refusal(nav.setNav(editor, [{ slug: "contact" }]))).toMatch(/has pages under it/);
    expect(await menu()).toEqual(["About", "Journal", "Contact"]);
    expect(await aboutRail()).toEqual(["Governance", "A short history"]);
  });

  it("🛑 deletes a childless item that leaves the menu, and the page stays on the site", async () => {
    // A row added from the picker and taken out again is exactly this case, and
    // keeping it would leave a second, invisible copy of a page that is already
    // in a rail — which the e2e suite proved by accumulating three of them in
    // the shared dev database on the first run.
    const advertising = await pages.createPage(editor, { slug: "advertising", title: "Advertising", heading: "Advertising" });
    await pages.publishPage(editor, advertising.id);
    const menuNow = (await nav.listNav(editor)).map((i) => ({ pageId: i.pageId, slug: i.pageId ? null : i.slug }));

    await nav.setNav(editor, [...menuNow, { pageId: advertising.id }]);
    expect(await menu()).toEqual(["About", "Journal", "Contact", "Advertising"]);

    await nav.setNav(editor, menuNow);
    const level0 = (await nav.listNavTree(editor)).filter((e) => e.root === "menu" && e.parentId === null);
    expect(level0.map((e) => e.slug).sort()).toEqual(["about", "contact", "journal"]);
    expect((await pages.listPages(editor)).find((p) => p.slug === "advertising")!.status).toBe("published");
  });

  // ── Privacy and Terms stay in the footer ──────────────────────────────────
  //
  // Footer-only is a promise about REACHABILITY, so what the office may not
  // do is make them unreachable — in two clicks, with no screen able to undo
  // it.

  it("🛑 refuses to take a required footer page out of the navigation", async () => {
    expect(await refusal(nav.removeNavEntry(editor, id.privacy!))).toMatch(/has to stay in the footer/);
    expect((await nav.listNavTree(editor)).find((e) => e.id === id.privacy)).toBeDefined();
  });

  // ── Entries the site cannot draw ──────────────────────────────────────────

  it("🛑 refuses to move a heading, which has no address to take anywhere", async () => {
    // `publicSections` skips a slugless entry AND everything under it, so a
    // footer column dragged into About would be stored, invisible, and answer
    // 200. The office makes no headings at all; the ones a rail has arrived by
    // a hub page being deleted.
    await entry("heading", { root: "menu", parentId: id.about!, position: 9, kind: "heading", label: "Society" });
    expect(await refusal(nav.moveNavEntry(editor, id.heading!, { root: "menu", parentId: id.governance! }))).toMatch(/no address/);
    expect(await refusal(nav.moveNavEntry(editor, id.heading!, { root: "menu", parentId: null }))).toMatch(/no address/);
    expect(await refusal(nav.moveNavEntry(editor, id.heading!, { root: "footer", parentId: null }))).toMatch(/no address/);
  });

  // ── Adding an entry ───────────────────────────────────────────────────────

  it("🛑 puts an existing page into the footer, so a removal has a way back", async () => {
    const constitution = (await pages.listPages(editor)).find((p) => p.slug === "constitution")!;
    await nav.addNavEntry(editor, { root: "footer", parentId: null }, { pageId: constitution.id });
    expect((await navRead.publicFooter()).links).toEqual([
      ["Privacy", "/privacy"],
      ["Donate", "/donate"],
      ["Constitution", "/constitution"],
    ]);
  });

  it("🛑 refuses the same target twice under one parent, a route the tree cannot draw, and a fourth level", async () => {
    expect(await refusal(nav.addNavEntry(editor, { root: "footer", parentId: null }, { slug: "welcome/step" }))).toMatch(
      /can't be put in the navigation/,
    );
    const privacyPage = (await pages.listPages(editor)).find((p) => p.slug === "privacy")!;
    expect(await refusal(nav.addNavEntry(editor, { root: "footer", parentId: null }, { pageId: privacyPage.id }))).toMatch(
      /already there/,
    );
    expect(await refusal(nav.addNavEntry(editor, { root: "menu", parentId: id.constitution! }, { slug: "committee" }))).toMatch(
      /The top menu draws 3 levels/,
    );
    expect(await refusal(nav.addNavEntry(editor, { root: "footer", parentId: id.privacy! }, { slug: "committee" }))).toMatch(
      /one list of pages/,
    );
  });

  // ── The top menu's name cap ───────────────────────────────────────────────
  //
  // The header draws a page under its own name (`pageMenuName`), so
  // `NAV_LABEL_MAX` is held on that name at every way a page reaches the menu's
  // first level, and at Publish for a page already there. A rail takes any
  // length.

  it("🛑 refuses a top-menu page whose name is longer than the header row takes", async () => {
    const tooLong = /too long for the top menu/;
    const long = "Information for prospective trainees";
    const created = await pages.createPage(editor, { slug: "trainees", title: long, heading: long });
    await pages.publishPage(editor, created.id);
    const about = (await pages.listPages(editor)).find((p) => p.slug === "about")!;

    expect(await refusal(nav.addNavEntry(editor, { root: "menu", parentId: null }, { pageId: created.id }))).toMatch(tooLong);
    expect(
      await refusal(nav.setNav(editor, [{ pageId: about.id }, { slug: "journal" }, { slug: "contact" }, { pageId: created.id }])),
    ).toMatch(tooLong);

    // In a rail it is fine, and moving it up from there is refused.
    await nav.addNavEntry(editor, { root: "menu", parentId: id.about! }, { pageId: created.id });
    const inRail = (await nav.listNavTree(editor)).find((e) => e.pageId === created.id)!;
    expect(await refusal(nav.moveNavEntry(editor, inRail.id, { root: "menu", parentId: null }))).toMatch(tooLong);
    expect(await menu()).toEqual(["About", "Journal", "Contact"]);

    // A page already in the menu cannot be published under a name too long for it.
    const draft = (await pages.getPage(editor, about.id))!.draft;
    await pages.saveDraft(editor, about.id, { content: { ...draft, title: long, heading: long } });
    expect(await refusal(pages.publishPage(editor, about.id))).toMatch(tooLong);
    expect(await menu()).toEqual(["About", "Journal", "Contact"]);

    // Twenty-four characters is within it.
    const fits = "Information for trainees";
    await pages.saveDraft(editor, about.id, { content: { ...draft, title: fits, heading: long } });
    await pages.publishPage(editor, about.id);
    expect(await menu()).toEqual([fits, "Journal", "Contact"]);
  });

  // ── Taking one out for good ───────────────────────────────────────────────

  it("🛑 removes an entry in one act, which is what “Move to… → Other pages” does", async () => {
    // `addNavEntry` without this makes rows nothing can take away: a link added
    // to the wrong column would need a developer. Removing it is one act.
    await nav.addNavEntry(editor, { root: "menu", parentId: id.governance! }, { slug: "committee" });
    const added = (await nav.listNavTree(editor)).find((e) => e.parentId === id.governance && e.slug === "committee")!;
    await nav.removeNavEntry(editor, added.id);
    expect((await nav.listNavTree(editor)).some((e) => e.id === added.id)).toBe(false);
  });

  it("🛑 refuses to remove a row with anything under it, or a heading", async () => {
    // The children come first: otherwise the FK's `on delete cascade` does the
    // wrong thing quietly.
    expect(await refusal(nav.removeNavEntry(editor, id.governance!))).toMatch(/entries under it/);
    // And a footer column has its own control beside the rows it owns, even
    // when it is empty — two doors onto one act is how the two come to disagree.
    const [empty] = await db
      .insert(schema.siteNavEntries)
      .values({ root: "footer", parentId: null, position: 9, kind: "heading", label: "Spare" })
      .returning({ id: schema.siteNavEntries.id });
    expect(await refusal(nav.removeNavEntry(editor, empty!.id))).toMatch(/is a heading, not a page/);
  });

  // ── What an entry is called ───────────────────────────────────────────────

  /**
   * 🛑 AN ENTRY WITH NO WORDING OF ITS OWN IS THE NORMAL CASE, AND IT MUST NOT
   * VANISH.
   *
   * `label` is an OVERRIDE — null means "whatever the target is called", which
   * is what the schema says and what the top menu has always done. A
   * `publicSections` that skipped a rail entry whose label is null would show
   * the entry on the admin screen and draw nothing on the site, with no error
   * anywhere. Both halves are reachable: clear the wording field, or add an
   * entry without one.
   *
   * Asserted from a RAW INSERT rather than by clearing the field, so it holds
   * whatever route puts a null in the column.
   */
  it("🛑 draws a rail entry that has no wording of its own, under the page's own name", async () => {
    const bursaryId = (await pages.createPage(editor, { slug: "bursary", title: "Memorial Bursary Fund", heading: "Memorial Bursary Fund" })).id;
    await pages.publishPage(editor, bursaryId);
    await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: id.about!, position: 2, kind: "page", pageId: bursaryId, label: null });
    // A code route with no wording either, because its name comes from a
    // different function again.
    await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: id.about!, position: 3, kind: "route", target: "committee", label: null });

    // "The Committee" and not "Committee": a code route's fallback name comes
    // from `PUBLIC_PAGE_NAMES`, which is what the route is CALLED rather than
    // what its address spells. The page's comes from its title or heading,
    // whichever is shorter. Both are the same rule the top menu has always
    // followed, and neither is the slug.
    expect(await aboutRail()).toEqual(["Governance", "A short history", "Memorial Bursary Fund", "The Committee"]);
  });

  // ── A section's own address ───────────────────────────────────────────────

  it("🛑 a section keeps its own address when the rail stops repeating it", async () => {
    // `paths` is what `SiteLayout` matches on to draw a rail and mark the item
    // in the header, and /about was in it only because the About rail's first
    // entry happens to point at /about. Since step 7 that self-link can be
    // dragged into another section, hidden or deleted — and any of the three
    // left /about drawing no rail at all, from an act about one line of a rail.
    // The model already answers it: a level-0 entry with children IS the
    // section.
    const aboutPaths = async (): Promise<readonly string[]> => (await nav.publicSections()).find((s) => s.href === "/about")?.paths ?? [];

    // This fixture has no self-link, which is the state deleting one leaves —
    // and on its own it was enough to lose the rail.
    expect(await aboutPaths()).toContain("/about");

    const aboutPage = (await pages.listPages(editor)).find((p) => p.slug === "about")!;
    await db
      .insert(schema.siteNavEntries)
      .values({ root: "menu", parentId: id.about!, position: 2, kind: "page", pageId: aboutPage.id, label: "About the Society" });
    const self = (await nav.listNavTree(editor)).find((e) => e.parentId === id.about && e.slug === "about")!;
    expect(await aboutPaths()).toContain("/about");

    await nav.moveNavEntry(editor, self.id, { root: "menu", parentId: id.journal! });
    expect(await aboutPaths()).toContain("/about");
    expect(await aboutRail()).toEqual(["Governance", "A short history"]);
  });

  // ── The caches ────────────────────────────────────────────────────────────

  /**
   * 🛑 CACHING IS OFF UNDER VITEST, WHICH IS WHY THIS TURNS IT BACK ON.
   *
   * `publicNav`, `publicSections` and `publicFooter` each skip their 30-second
   * cache when `VITEST` is set — the rule `settings.ts` follows, and the right
   * default, because a TTL would serve the previous test's tree. It is also the
   * reason a DROPPED INVALIDATION cannot be caught by any other test in this
   * file: they all read the table every time. So the environment is restored
   * and all three caches cleared on the way out, whatever happens in between.
   */
  const withLiveCaches = async (body: () => Promise<void>): Promise<void> => {
    const vitest = process.env.VITEST;
    delete process.env.VITEST;
    try {
      await body();
    } finally {
      if (vitest !== undefined) process.env.VITEST = vitest;
      nav.invalidateNavCache();
      nav.invalidateRailCache();
      navRead.invalidateFooterCache();
    }
  };

  it("🛑 the public footer follows a tree edit rather than serving the old one for 30 seconds", async () => {
    await withLiveCaches(async () => {
      const footer = async (): Promise<[string, string | null][]> => (await navRead.publicFooter()).links;
      expect(await footer()).toEqual([["Privacy", "/privacy"], ["Donate", "/donate"]]);

      // The footer's read lives in its own module — split from `site-nav.ts`
      // for a concurrency fact rather than an architectural one — and the
      // invalidation was dropped at exactly that seam. Every verb on the
      // Navigation screen cleared the menu's cache and the rails' and left this
      // one alone, which reads as "I changed it and the site didn't".
      await nav.reorderNavLevel(editor, "footer", null, [id.donate!, id.privacy!]);
      expect(await footer()).toEqual([["Donate", "/donate"], ["Privacy", "/privacy"]]);

      // Donate rather than Privacy: Privacy cannot leave the footer at all,
      // which is its own test above.
      await nav.removeNavEntry(editor, id.donate!);
      expect(await footer()).toEqual([["Privacy", "/privacy"]]);

      // And an entry MOVED into the footer arrives in it — the same
      // invalidation, reached from the menu root.
      await nav.moveNavEntry(editor, id.history!, { root: "footer", parentId: null });
      expect(await footer()).toEqual([["Privacy", "/privacy"], ["A short history", "/about/history"]]);
    });
  });

  it("🛑 the public footer follows a page that is deleted out from under it", async () => {
    await withLiveCaches(async () => {
      expect((await navRead.publicFooter()).links).toEqual([["Privacy", "/privacy"], ["Donate", "/donate"]]);
      const privacy = (await pages.listPages(editor)).find((p) => p.slug === "privacy")!;
      await pages.deletePage(editor, privacy.id);
      expect((await navRead.publicFooter()).links).toEqual([["Donate", "/donate"]]);
    });
  });
});
