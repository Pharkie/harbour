import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * 🛑 WHAT REPLACED `CHROME_LINKS` (docs/site-navigation.md, step 6).
 *
 * The page editor asks one question before an unpublish or a delete: what does
 * the site's navigation lose if this page goes? The answer comes from the
 * TREE the office edits on Website → Navigation, not from a hand-kept list of
 * addresses: a list read off the TopNav, Footer and SiteLayout source files
 * drifts from the tree and nothing fails, because both sides of the test are
 * the same files.
 *
 * So every case below changes the TREE and watches the answer follow it: it
 * hides an entry, moves one, and puts a page in two places at once.
 *
 * The fixture is a small tree of its own rather than the migration's fifty rows,
 * for the reason `site-nav-tree.integration.test.ts` gives: every case here is
 * about a shape. That the seed IS the site is
 * `site-nav-entries.integration.test.ts`'s job.
 */
describe.skipIf(!hasDb)("where a page sits in the navigation (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let nav: typeof import("../../src/services/site-nav.js");
  let pages: typeof import("../../src/services/site-pages.js");

  const editorId = "00000000-0000-0000-0000-0000000000f1";
  const editor = { id: editorId, role: "website_editor" as const };

  /** Ids of the fixture's entries and pages, by the name they carry. */
  let id: Record<string, string>;
  let pageId: Record<string, string>;

  const entry = async (
    name: string,
    row: {
      root: "menu" | "footer";
      parentId: string | null;
      position: number;
      kind: "page" | "route" | "heading";
      pageId?: string;
      target?: string;
      label: string | null;
    },
  ): Promise<void> => {
    const [written] = await db.insert(schema.siteNavEntries).values(row).returning({ id: schema.siteNavEntries.id });
    id[name] = written!.id;
  };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    nav = await import("../../src/services/site-nav.js");
    pages = await import("../../src/services/site-pages.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: editorId, email: "nav-places@example.com", firstName: "Ed", lastName: "Itor" });

    // The shape of the real site, in miniature:
    //
    //   Top menu   About          /about              ← a section
    //                Governance   /about/governance   ← a group in its rail
    //                  Constitution /constitution     ← ALSO in the footer
    //                History      /about/history      ← in the rail
    //   Footer     Constitution   /constitution
    //   (nowhere)  Bursary        /bursary
    const page = async (slug: string, heading: string): Promise<string> => {
      const created = await pages.createPage(editor, { slug, title: heading, heading });
      await pages.publishPage(editor, created.id);
      return created.id;
    };
    pageId = {
      about: await page("about", "About"),
      governance: await page("about/governance", "Governance"),
      constitution: await page("constitution", "Constitution"),
      history: await page("about/history", "A short history"),
      bursary: await page("bursary", "Memorial Bursary Fund"),
    };

    id = {};
    await entry("about", { root: "menu", parentId: null, position: 0, kind: "page", pageId: pageId.about, label: "About" });
    await entry("governance", { root: "menu", parentId: id.about!, position: 0, kind: "page", pageId: pageId.governance, label: "Governance" });
    await entry("constitution", { root: "menu", parentId: id.governance!, position: 0, kind: "page", pageId: pageId.constitution, label: "Constitution" });
    await entry("history", { root: "menu", parentId: id.about!, position: 1, kind: "page", pageId: pageId.history, label: "A short history" });
    await entry("footerConstitution", { root: "footer", parentId: null, position: 0, kind: "page", pageId: pageId.constitution, label: "Constitution" });
  });

  const trails = async (name: string): Promise<string[]> => (await nav.pageNavPlacements(pageId[name]!)).map((p) => p.trail);

  // ── A page in a rail is reported with its trail ────────────────────────────

  it("names the place a rail entry sits, root first", async () => {
    // The whole point of a trail rather than a boolean: "Governance" appears in
    // a tree of thirty and the editor has to be told WHICH one.
    expect(await nav.pageNavPlacements(pageId.governance!)).toEqual([{ root: "menu", trail: "Top menu → About → Governance" }]);
  });

  it("reports a page that is in two places, in both roots", async () => {
    // /constitution really is in two: the About rail's Governance group and the
    // footer. `CHROME_LINKS` held one entry per address and
    // could not say this at all.
    expect(await nav.pageNavPlacements(pageId.constitution!)).toEqual([
      { root: "menu", trail: "Top menu → About → Governance → Constitution" },
      { root: "footer", trail: "Footer → Constitution" },
    ]);
  });

  // ── A page nowhere in the tree reports nothing ────────────────────────────

  it("reports nothing for a page that is in no menu", async () => {
    expect(await nav.pageNavPlacements(pageId.bursary!)).toEqual([]);
  });

  // ── The answer follows the tree, which is the whole reason for the change ──

  it("🛑 follows a Move to…, where the deleted hand-kept list could not", async () => {
    await nav.moveNavEntry(editor, id.constitution!, { root: "menu", parentId: id.about! });
    expect(await trails("constitution")).toEqual(["Top menu → About → Constitution", "Footer → Constitution"]);
  });

  it("follows the page when its address changes, because an entry holds the row", async () => {
    // The asymmetry the tree exists to close: the About rail named /constitution
    // by PATH and silently lost it on a move. The trail is unmoved because the
    // navigation is unmoved — which is decision 2, seen from the editor's side.
    await pages.movePage(editor, pageId.constitution!, "about/governance/constitution");
    expect(await trails("constitution")).toEqual(["Top menu → About → Governance → Constitution", "Footer → Constitution"]);
  });
});
