import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { SitePageContent } from "../../src/lib/site-blocks.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The News section: a page can carry a date, and the "Pages
// in this section" block lists a section's dated pages newest first, then the
// undated ones in the tree's order. The date travels in the page's content, so
// it is saved into the draft and goes live on Publish like the heading beside
// it — which is what these check, through the route the editor calls.
describe.skipIf(!hasDb)("a page's date, and the news listing (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let pages: typeof import("../../src/services/site-pages.js");
  let navRead: typeof import("../../src/services/site-nav-read.js");
  let nav: typeof import("../../src/services/site-nav.js");
  let route: typeof import("../../src/pages/api/website/pages/[id]/index.js");

  const editorId = "00000000-0000-0000-0000-0000000000d7";
  const editor = { id: editorId, role: "website_editor" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    pages = await import("../../src/services/site-pages.js");
    navRead = await import("../../src/services/site-nav-read.js");
    nav = await import("../../src/services/site-nav.js");
    route = await import("../../src/pages/api/website/pages/[id]/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: editorId, email: "news-editor@example.com", firstName: "Ed", lastName: "Itor" });
  });

  const content = (over: Partial<SitePageContent> = {}): SitePageContent => ({
    title: "Submission to the Future of Counselling and Psychotherapy Commission",
    heading: "Submission to the Future of Counselling and Psychotherapy Commission",
    description: "",
    body: "<p>The Society's response.</p>",
    ...over,
  });

  /** The editor's save, through the real route: PATCH /api/website/pages/:id. */
  const save = async (id: string, body: SitePageContent): Promise<Response> =>
    route.PATCH({
      params: { id },
      request: new Request(`http://localhost/api/website/pages/${id}`, { method: "PATCH", body: JSON.stringify({ content: body }) }),
      locals: { actor: editor },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;

  const aPage = (slug = "about/news/pcpb-submission") => pages.createPage(editor, { slug, title: "Submission", heading: "Submission" });

  it("a date saved through the editor's route is in the draft, and reaches the site on Publish", async () => {
    const page = await aPage();
    await pages.saveDraft(editor, page.id, { content: content() });
    await pages.publishPage(editor, page.id);

    const res = await save(page.id, content({ date: "2026-03-27" }));
    expect(res.status).toBe(200);
    const saved = (await res.json()) as { draft: { date?: string }; status: string };
    expect(saved.draft.date).toBe("2026-03-27");
    // A draft change like any other: the live page has no date until Publish.
    expect(saved.status).toBe("changed");
    expect((await pages.getPublishedPage("about/news/pcpb-submission"))?.date).toBeUndefined();

    await pages.publishPage(editor, page.id);
    expect((await pages.getPublishedPage("about/news/pcpb-submission"))?.date).toBe("2026-03-27");
  });

  it("drops a malformed or impossible date rather than storing it, and a cleared one clears it", async () => {
    const page = await aPage();
    for (const bad of ["27/03/2026", "2026-02-30", "2026-03-27T09:00:00Z"]) {
      const res = await save(page.id, content({ date: bad }));
      expect(res.status, bad).toBe(200);
      expect((await pages.getPage(editor, page.id))?.draft, bad).not.toHaveProperty("date");
    }

    await save(page.id, content({ date: "2026-05-13" }));
    expect((await pages.getPage(editor, page.id))?.draft.date).toBe("2026-05-13");
    // The date input, emptied, posts "".
    await save(page.id, content({ date: "" }));
    expect((await pages.getPage(editor, page.id))?.draft).not.toHaveProperty("date");
  });

  it("🛑 a published page stored before dates existed stays Published when saved with the date left empty", async () => {
    // Stored the way every page on the site is today: no `date` key at all.
    const [row] = await db
      .insert(schema.sitePages)
      .values({ slug: "constitution", draft: content(), published: content(), publishedAt: new Date() })
      .returning({ id: schema.sitePages.id });
    expect((await pages.getPage(editor, row!.id))?.status).toBe("published");

    await save(row!.id, content({ date: "" }));
    expect((await pages.getPage(editor, row!.id))?.status).toBe("published");
  });

  describe("the listing", () => {
    /** A published page with this heading and date, placed under `parentId`
     *  at `position` — the state "Move to…" and the date field leave behind. */
    const place = async (parentId: string, position: number, slug: string, heading: string, date?: string) => {
      const c = content({ title: heading, heading, ...(date ? { date } : {}) });
      const [p] = await db
        .insert(schema.sitePages)
        .values({ slug, draft: c, published: c, publishedAt: new Date() })
        .returning({ id: schema.sitePages.id });
      await db.insert(schema.siteNavEntries).values({ root: "menu", parentId, position, kind: "page", pageId: p!.id });
      return p!.id;
    };

    let newsEntry: string;
    let topEntry: string;
    beforeEach(async () => {
      const hub = content({ title: "News", heading: "News", body: '<div data-block="section-pages"></div>' });
      const [about, news] = await db
        .insert(schema.sitePages)
        .values([
          { slug: "about", draft: hub, published: hub, publishedAt: new Date() },
          { slug: "about/news", draft: hub, published: hub, publishedAt: new Date() },
        ])
        .returning({ id: schema.sitePages.id });
      const [top] = await db
        .insert(schema.siteNavEntries)
        .values({ root: "menu", parentId: null, position: 0, kind: "page", pageId: about!.id, label: "About" })
        .returning({ id: schema.siteNavEntries.id });
      const [entry] = await db
        .insert(schema.siteNavEntries)
        .values({ root: "menu", parentId: top!.id, position: 0, kind: "page", pageId: news!.id })
        .returning({ id: schema.siteNavEntries.id });
      newsEntry = entry!.id;
      topEntry = top!.id;
    });

    it("🛑 lists dated pages newest first, then the undated in the tree's order", async () => {
      // Tree order deliberately NOT date order, with undated pages in between
      // and two pages on one day.
      await place(newsEntry, 0, "about/news/undated-first", "Press enquiries");
      await place(newsEntry, 1, "about/news/pcpb-submission", "Submission to the Commission", "2026-03-27");
      await place(newsEntry, 2, "about/news/undated-second", "Media pack");
      await place(newsEntry, 3, "about/news/bulletin", "Bulletin guideline", "2026-05-13");
      await place(newsEntry, 4, "about/news/cpd", "Updated CPD requirements", "2025-11-15");
      await place(newsEntry, 5, "about/news/same-day", "AGM notice", "2026-05-13");

      const listed = await navRead.sectionPages("about/news");
      expect(listed.map((p) => [p.label, p.date])).toEqual([
        ["Bulletin guideline", "2026-05-13"],
        ["AGM notice", "2026-05-13"],
        ["Submission to the Commission", "2026-03-27"],
        ["Updated CPD requirements", "2025-11-15"],
        ["Press enquiries", null],
        ["Media pack", null],
      ]);
    });

    const about = async () => (await nav.publicSections()).find((s) => s.href === "/about")!;
    const railEntry = (section: Awaited<ReturnType<typeof about>>, label: string) => section.rail.find((e) => e.label === label);

    it("🛑 the About rail draws News and not the dated pages under it, which stay in the section", async () => {
      await place(newsEntry, 0, "about/news/pcpb-submission", "Submission to the Commission", "2026-03-27");
      await place(newsEntry, 1, "about/news/press", "Press enquiries");
      await place(newsEntry, 2, "about/news/bulletin", "Bulletin guideline", "2026-05-13");

      const section = await about();
      // The undated page is not news, so it is drawn as any page is.
      expect(railEntry(section, "News")).toEqual({ label: "News", href: "/about/news", items: [{ label: "Press enquiries", href: "/about/news/press" }] });
      // Each dated page still draws the About rail and marks About in the
      // header, and the rail knows to mark News on it.
      expect(section.paths).toEqual(expect.arrayContaining(["/about/news/pcpb-submission", "/about/news/bulletin"]));
      expect(section.listed).toEqual({ "/about/news/pcpb-submission": "/about/news", "/about/news/bulletin": "/about/news" });
    });

    it("🛑 a dated page stays in the rail where the page above it does not list its pages", async () => {
      // Otherwise a date would take the page off every route a reader has to it.
      const prose = content({ title: "Governance", heading: "Governance", body: "<p>How the Society is run.</p>" });
      const [gov] = await db
        .insert(schema.sitePages)
        .values({ slug: "about/governance", draft: prose, published: prose, publishedAt: new Date() })
        .returning({ id: schema.sitePages.id });
      const [govEntry] = await db
        .insert(schema.siteNavEntries)
        .values({ root: "menu", parentId: topEntry, position: 1, kind: "page", pageId: gov!.id })
        .returning({ id: schema.siteNavEntries.id });
      await place(govEntry!.id, 0, "about/governance/agm", "AGM notice", "2026-07-04");

      const section = await about();
      expect(railEntry(section, "Governance")).toEqual({ label: "Governance", href: "/about/governance", items: [{ label: "AGM notice", href: "/about/governance/agm" }] });
      expect(section.listed).toEqual({});
    });
  });
});
