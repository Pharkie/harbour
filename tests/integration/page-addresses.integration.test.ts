import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * 🛑 A PAGE'S ADDRESS FOLLOWS WHERE IT SITS IN THE MENU.
 *
 * Move to… moves the address with the page, the pages under it follow, and
 * every old address forwards through `site_page_redirects` — the table the
 * editor's own "Change" has always written. And because the Journal's own
 * pages live at `/journal/<one part>`, the shape of an article's address,
 * a page and an article may never hold the same one: refused by the services
 * with a sentence, and by a trigger on each table for everything else.
 */
describe.skipIf(!hasDb)("a page's address follows the menu (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let nav: typeof import("../../src/services/site-nav.js");
  let pages: typeof import("../../src/services/site-pages.js");
  let journal: typeof import("../../src/services/journal.js");

  const editorId = "00000000-0000-0000-0000-0000000000a1";
  const editor = { id: editorId, role: "website_editor" as const };
  const admin = { id: editorId, role: "superadmin" as const };

  let id: Record<string, string>;
  let page: Record<string, string>;

  const entry = async (
    name: string,
    row: { parentId: string | null; position: number; kind: "page" | "route"; pageId?: string; target?: string; label: string },
  ): Promise<void> => {
    const [written] = await db
      .insert(schema.siteNavEntries)
      .values({ root: "menu", ...row })
      .returning({ id: schema.siteNavEntries.id });
    id[name] = written!.id;
  };
  const slugOf = async (pageId: string): Promise<string> =>
    (await db.select({ slug: schema.sitePages.slug }).from(schema.sitePages).where(eq(schema.sitePages.id, pageId)))[0]!.slug;
  const refusal = async (write: Promise<unknown>): Promise<string> => {
    try {
      await write;
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error("it was accepted");
  };
  const article = async (slug: string): Promise<void> => {
    await db.insert(schema.journalArticles).values({ title: slug, slug });
  };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    nav = await import("../../src/services/site-nav.js");
    pages = await import("../../src/services/site-pages.js");
    journal = await import("../../src/services/journal.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: editorId, email: "addresses@example.com", firstName: "Ad", lastName: "Dress" });

    //   Top menu   About              /about
    //                Governance       /about/governance
    //                  Constitution   /constitution
    //                  Policies       /about/governance/policies (never published)
    //              Journal            /journal (a route)
    //                Read the journal /journal (a route)
    //              Events             /events (a route)
    //   Other pages:  Sea Dialogues /sea-dialogues
    const make = async (slug: string, heading: string, publish = true): Promise<string> => {
      const created = await pages.createPage(editor, { slug, title: heading, heading });
      if (publish) await pages.publishPage(editor, created.id);
      return created.id;
    };
    page = {
      about: await make("about", "About"),
      governance: await make("about/governance", "Governance"),
      constitution: await make("constitution", "Constitution"),
      policies: await make("about/governance/policies", "Policy documents", false),
      dialogues: await make("sea-dialogues", "Society Dialogues"),
      contributors: await make("for-contributors", "Information for contributors"),
    };
    id = {};
    await entry("about", { parentId: null, position: 0, kind: "page", pageId: page.about, label: "About" });
    await entry("governance", { parentId: id.about!, position: 0, kind: "page", pageId: page.governance, label: "Governance" });
    await entry("constitution", { parentId: id.governance!, position: 0, kind: "page", pageId: page.constitution, label: "Constitution" });
    await entry("policies", { parentId: id.governance!, position: 1, kind: "page", pageId: page.policies, label: "Policy documents" });
    await entry("contributors", { parentId: id.about!, position: 1, kind: "page", pageId: page.contributors, label: "Information for contributors" });
    await entry("journal", { parentId: null, position: 1, kind: "route", target: "journal", label: "Journal" });
    await entry("read", { parentId: id.journal!, position: 0, kind: "route", target: "journal", label: "Read the journal" });
    await entry("events", { parentId: null, position: 2, kind: "route", target: "events", label: "Events" });
  });

  // ── Move to… ──────────────────────────────────────────────────────────────

  it("🛑 moves a page into the Journal, to /journal/<its last part>, and forwards the old address", async () => {
    await nav.moveNavEntry(editor, id.contributors!, { root: "menu", parentId: id.journal! });
    expect(await slugOf(page.contributors!)).toBe("journal/for-contributors");
    expect(await pages.redirectTargetFor("for-contributors")).toBe("journal/for-contributors");
    // The redirect is on the Redirects screen, in the same table the editor's
    // own "Change" writes.
    const listed = await pages.listAllRedirects(editor);
    expect(listed.map((r) => [r.fromSlug, r.toSlug])).toContainEqual(["for-contributors", "journal/for-contributors"]);
    // And the article route has a page to serve there.
    const served = await pages.editablePageFor(null, "journal/for-contributors", false);
    expect(served?.page?.heading).toBe("Information for contributors");
    // The tree the screen reads carries the new address.
    expect((await nav.listNavTree(editor)).find((e) => e.id === id.contributors)?.slug).toBe("journal/for-contributors");
  });

  it("🛑 takes the pages under it along, each keeping its last part, each with a redirect", async () => {
    await nav.moveNavEntry(editor, id.governance!, { root: "menu", parentId: id.journal! });
    expect(await slugOf(page.governance!)).toBe("journal/governance");
    expect(await slugOf(page.constitution!)).toBe("journal/governance/constitution");
    expect(await slugOf(page.policies!)).toBe("journal/governance/policies");
    expect(await pages.redirectTargetFor("about/governance")).toBe("journal/governance");
    expect(await pages.redirectTargetFor("constitution")).toBe("journal/governance/constitution");
    // A page never published leaves no redirect: nothing outside Harbour has
    // ever seen its address.
    const from = (await db.select().from(schema.sitePageRedirects)).map((r) => r.fromSlug);
    expect(from).not.toContain("about/governance/policies");
  });

  /** Redirects whose source is where a page now LIVES: a loop, since the
   *  catch-all finds the page first and the redirect is a lie on the list. */
  const loops = async (): Promise<string[]> =>
    (
      await db.execute<{ from_slug: string }>(
        sql`select r.from_slug from site_page_redirects r join site_pages p on p.slug = r.from_slug`,
      )
    ).map((r) => r.from_slug);

  it("🛑 never leaves a redirect from an address a page lives at: there and back again is no loop", async () => {
    await nav.moveNavEntry(editor, id.governance!, { root: "menu", parentId: id.journal! });
    expect(await loops()).toEqual([]);
    await nav.moveNavEntry(editor, id.governance!, { root: "menu", parentId: id.about! });
    // Governance is back at its first address, which forwards nowhere, and the
    // one it held in between forwards to it. (The Constitution follows the
    // rule now, so it comes back under Governance, and /constitution forwards.)
    expect(await loops()).toEqual([]);
    expect(await pages.redirectTargetFor("about/governance")).toBeNull();
    expect(await pages.redirectTargetFor("journal/governance")).toBe("about/governance");
    expect(await pages.redirectTargetFor("constitution")).toBe("about/governance/constitution");
    // The editor's Change the same way.
    await pages.movePage(editor, page.governance!, "about/running-the-society");
    await pages.movePage(editor, page.governance!, "about/governance");
    expect(await loops()).toEqual([]);
  });

  it("🛑 makes no chains: every old address reaches the page in one hop, however many moves ago", async () => {
    // A redirect points at the PAGE (`site_page_redirects.page_id`), never at
    // an address, so it cannot go stale when the page moves again.
    await nav.moveNavEntry(editor, id.contributors!, { root: "menu", parentId: id.journal! });
    // Out of a journal page's address takes Journal as well as Website.
    await nav.moveNavEntry(admin, id.contributors!, { root: "menu", parentId: id.governance! });
    const now = await slugOf(page.contributors!);
    expect(now).toBe("about/governance/for-contributors");
    for (const old of ["for-contributors", "journal/for-contributors"]) expect(await pages.redirectTargetFor(old)).toBe(now);
    expect(await loops()).toEqual([]);
  });

  // ── Two pages into one place, one after the other ─────────────────────────
  //
  // Two pages moved into About → News one after the other: the Commission
  // submission (`/about/news/pcpb-submission`), then the bulletin guideline,
  // which Move to… puts at `/bulletin-content`. Not the order: the second
  // page's own address, `/about/news/bulletin-content`, is one the code
  // forwards (MOVES), so the rule must ask of the PLACE, not whether the code
  // owns that one address.

  /** What the office does: New page → News, where it goes About; Publish.
   *  Returns News's tree entry. */
  const newsUnderAbout = async (): Promise<string> => {
    const news = await pages.createPage(editor, { slug: "about/news", title: "News", heading: "News", navParent: id.about! });
    await pages.publishPage(editor, news.id);
    return (await nav.listNavTree(editor)).find((e) => e.pageId === news.id)!.id;
  };
  /** A published page with an entry under `parent`. */
  const filed = async (name: string, slug: string, heading: string, parent: string): Promise<string> => {
    const created = await pages.createPage(editor, { slug, title: heading, heading });
    await pages.publishPage(editor, created.id);
    await entry(name, { parentId: parent, position: 10 + Object.keys(id).length, kind: "page", pageId: created.id, label: heading });
    return created.id;
  };
  /** Move to…, checking the address the dialog promises is the one written:
   *  the dialog asks `planAddresses` of the tree the screen reads. */
  const moveTo = async (name: string, pageId: string, parentId: string): Promise<string> => {
    const { planAddresses } = await import("../../src/lib/page-address.js");
    const promised = planAddresses(await nav.listNavTree(editor), id[name]!, parentId).find((c) => c.pageId === pageId)?.to;
    await nav.moveNavEntry(editor, id[name]!, { root: "menu", parentId });
    const now = await slugOf(pageId);
    expect(now, "the address the Move to… dialog offered").toBe(promised);
    return now;
  };

  it("🛑 moves two pages into News one after the other, each to /about/news/<its last part>", async () => {
    const submission = await filed("submission", "about/governance/pcpb-submission", "Submission to the Psychotherapy Commission", id.governance!);
    const notice = await filed("notice", "about/governance/agm-2026", "Notice of the 2026 AGM", id.governance!);
    const news = await newsUnderAbout();

    expect(await moveTo("submission", submission, news)).toBe("about/news/pcpb-submission");
    // Dated and published in between, the way the office does it.
    const detail = await pages.getPage(editor, submission);
    await pages.saveDraft(editor, submission, { content: { ...detail!.draft, date: "2026-03-27" } });
    await pages.publishPage(editor, submission);
    expect(await moveTo("notice", notice, news)).toBe("about/news/agm-2026");

    expect(await pages.redirectTargetFor("about/governance/pcpb-submission")).toBe("about/news/pcpb-submission");
    expect(await pages.redirectTargetFor("about/governance/agm-2026")).toBe("about/news/agm-2026");
    const tree = await nav.listNavTree(editor);
    expect(tree.filter((e) => e.parentId === news).map((e) => e.slug)).toEqual(["about/news/pcpb-submission", "about/news/agm-2026"]);
    expect(await loops()).toEqual([]);
  });

  it("🛑 refuses a move whose address the code forwards, and never files the page at the top level instead", async () => {
    const submission = await filed("submission", "about/governance/pcpb-submission", "Submission to the Psychotherapy Commission", id.governance!);
    const bulletin = await filed("bulletin", "about/governance/bulletin-content", "Content Sharing Guideline for the Bulletin", id.governance!);
    const news = await newsUnderAbout();
    expect(await moveTo("submission", submission, news)).toBe("about/news/pcpb-submission");

    // `/about/news/bulletin-content` forwards to the guideline's new home, so
    // no page can be seen there. The refusal says so, and nothing moves.
    expect(await refusal(nav.moveNavEntry(editor, id.bulletin!, { root: "menu", parentId: news }))).toBe(
      "/about/news/bulletin-content forwards to /about/publications/bulletin-guidelines, so a page can't live there",
    );
    expect(await slugOf(bulletin)).toBe("about/governance/bulletin-content");
    expect((await nav.listNavTree(editor)).find((e) => e.id === id.bulletin)?.parentId).toBe(id.governance);
    expect(await pages.redirectTargetFor("about/governance/bulletin-content")).toBeNull();
  });

  it("🛑 refuses the whole move when one address deep in it is taken, and changes nothing", async () => {
    await pages.createPage(editor, { slug: "journal/governance/constitution", title: "Taken", heading: "Taken" });
    expect(await refusal(nav.moveNavEntry(editor, id.governance!, { root: "menu", parentId: id.journal! }))).toMatch(
      /A page already exists at \/journal\/governance\/constitution/,
    );
    expect(await slugOf(page.governance!)).toBe("about/governance");
    expect(await slugOf(page.constitution!)).toBe("constitution");
    expect((await nav.listNavTree(editor)).find((e) => e.id === id.governance)?.parentId).toBe(id.about);
  });

  it("\"Add to menu…\" gives a page in no menu the address of its place", async () => {
    await nav.addNavEntry(editor, { root: "menu", parentId: id.journal! }, { pageId: page.dialogues });
    expect(await slugOf(page.dialogues!)).toBe("journal/sea-dialogues");
    expect(await pages.redirectTargetFor("sea-dialogues")).toBe("journal/sea-dialogues");
  });

  it("🛑 never moves Privacy or Terms, by Add to menu…, Move to… or Change", async () => {
    // Their protection is their address: the join wizard's footer, the phone
    // footer and the footer's refusals all find them by it.
    const privacy = (await pages.createPage(editor, { slug: "privacy", title: "Privacy policy", heading: "Privacy policy" })).id;
    await pages.publishPage(editor, privacy);
    expect(await refusal(nav.addNavEntry(editor, { root: "menu", parentId: id.governance! }, { pageId: privacy }))).toMatch(/keeps its address/);
    expect(await refusal(pages.movePage(editor, privacy, "privacy-notice"))).toMatch(/keeps its address/);
    expect(await slugOf(privacy)).toBe("privacy");
    expect((await nav.listNavTree(editor)).some((e) => e.pageId === privacy)).toBe(false);
    // At the top level it keeps its address anyway, so that is allowed; moving
    // it from there under a section is not.
    await nav.addNavEntry(editor, { root: "menu", parentId: null }, { pageId: privacy });
    const placed = (await nav.listNavTree(editor)).find((e) => e.pageId === privacy)!;
    expect(await refusal(nav.moveNavEntry(editor, placed.id, { root: "menu", parentId: id.about! }))).toMatch(/keeps its address/);
    expect(await slugOf(privacy)).toBe("privacy");
  });

  // ── The editor's own "Change" ─────────────────────────────────────────────

  it("🛑 the pages under a page follow a change of its address in the editor", async () => {
    await pages.movePage(editor, page.governance!, "about/running-the-society");
    expect(await slugOf(page.governance!)).toBe("about/running-the-society");
    expect(await slugOf(page.constitution!)).toBe("about/running-the-society/constitution");
    expect(await slugOf(page.policies!)).toBe("about/running-the-society/policies");
    expect(await pages.redirectTargetFor("about/governance")).toBe("about/running-the-society");
    expect(await pages.redirectTargetFor("constitution")).toBe("about/running-the-society/constitution");
  });

  // ── A page and an article never share an address ──────────────────────────

  it("🛑 refuses to move a page to an address a journal article holds, and changes nothing", async () => {
    await article("for-contributors");
    expect(await refusal(nav.moveNavEntry(editor, id.contributors!, { root: "menu", parentId: id.journal! }))).toMatch(
      /\/journal\/for-contributors is a journal article's address/,
    );
    expect(await slugOf(page.contributors!)).toBe("for-contributors");
    expect((await nav.listNavTree(editor)).find((e) => e.id === id.contributors)?.parentId).toBe(id.about);
  });

  it("🛑 gives a new article a different slug when a page holds its address, or once held it", async () => {
    await nav.moveNavEntry(editor, id.contributors!, { root: "menu", parentId: id.journal! });
    const created = await journal.createArticle(admin, "For contributors");
    const [row] = await db.select({ slug: schema.journalArticles.slug }).from(schema.journalArticles).where(eq(schema.journalArticles.id, created.id));
    expect(row!.slug).toBe("for-contributors-2");
    expect(await journal.journalSlugTaken("for-contributors")).toBe(true);
    // An address a page moved AWAY from still forwards, so it is taken too.
    // Back under About: "Information for contributors" is too long a name for
    // the top menu (`NAV_LABEL_MAX`).
    await nav.moveNavEntry(admin, id.contributors!, { root: "menu", parentId: id.about! });
    expect(await journal.journalSlugTaken("for-contributors")).toBe(true);
    expect(await journal.journalSlugTaken("nobody-here")).toBe(false);
  });

  it("🛑 is impossible in the database too, whichever table is written first", async () => {
    // For every writer that does not come through the services: the OJS
    // importer, the pipeline import, a script, a migration.
    await nav.moveNavEntry(editor, id.contributors!, { root: "menu", parentId: id.journal! });
    await expect(article("for-contributors")).rejects.toThrow();
    await article("editorial");
    await expect(db.execute(sql`update site_pages set slug = 'journal/editorial' where id = ${page.constitution!}`)).rejects.toThrow();
    // Two parts below the Journal is no article's address, so it is free.
    await db.execute(sql`update site_pages set slug = 'journal/editorial/notes' where id = ${page.constitution!}`);
  });
});
