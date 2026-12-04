import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { withLiveLinks } from "../../src/lib/site-blocks.js";
import { chromeLinkIsLive } from "../../src/lib/site-routes.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * HIDING A PAGE TAKES ITS LINKS WITH IT — INCLUDING THE ONES IN A HUB'S BODY.
 *
 * The About rail drops a link to a page that is not live (`chromeLinkIsLive`).
 * The hub page BESIDE the rail must too: `withLiveLinks` only rewrites an
 * anchor carrying `data-page-id`, so a hub listing /constitution as a plain
 * address would leave the page a reader is actually on offering a live link
 * into a 404 once the Constitution is hidden from Website → Pages.
 *
 * This is the pair, asserted together: the rail and the hub must agree about
 * whether a page is on the site. Written as an integration test because the
 * claim is about what the DATABASE says is live — `resolvePageLinks` returns
 * nothing for an unpublished page, and that is the mechanism doing the work.
 */
describe.skipIf(!hasDb)("a hidden page leaves the hub page that links it (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let pages: typeof import("../../src/services/site-pages.js");

  const editorId = "00000000-0000-0000-0000-0000000000f1";
  const editor = { id: editorId, role: "website_editor" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    pages = await import("../../src/services/site-pages.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: editorId, email: "hub-editor@example.com", firstName: "Ed", lastName: "Itor" });
  });

  /** A page, with words, on the site. */
  const livePage = async (slug: string, heading: string, body?: string) => {
    const page = await pages.createPage(editor, { slug, title: heading, heading });
    await pages.saveDraft(editor, page.id, {
      content: { title: heading, heading, description: "", body: body ?? `<p>${heading}.</p>` },
    });
    await pages.publishPage(editor, page.id);
    return page;
  };

  /**
   * The governance hub as it stands after
   * `20260904T120345_hub_pages_link_by_page_id.sql`: /committee is a code route
   * and stays an address, the Constitution is a page and is named by id.
   */
  const governanceBody = (constitutionId: string) =>
    "<ul>\n" +
    '<li><a href="/committee">Committee</a> — the members elected to run the Society.</li>\n' +
    `<li><a href="#" data-page-id="${constitutionId}">Constitution</a> — the rules the Society agreed for itself.</li>\n` +
    "</ul>";

  /** What a visitor is served: the body with its internal links resolved. */
  const rendered = async (slug: string) => {
    const content = await pages.getPublishedPage(slug);
    expect(content, `/${slug} is not on the site`).not.toBeNull();
    const html = content!.body;
    const ids = [...html.matchAll(/data-page-id="([0-9a-f-]{36})"/gi)].map((m) => m[1]!);
    return withLiveLinks(html, await pages.resolvePageLinks(ids));
  };

  it("renders the link while the Constitution is on the site", async () => {
    const constitution = await livePage("constitution", "Constitution");
    await livePage("about/governance", "Governance", governanceBody(constitution.id));

    // The href follows the page rather than repeating what somebody typed.
    expect(await rendered("about/governance")).toContain('<a href="/constitution" data-page-id=');
    expect(chromeLinkIsLive("/constitution", await pages.livePagePaths())).toBe(true);
  });

  it("unlinks the hub's link when the Constitution is hidden, exactly as the rail drops it", async () => {
    const constitution = await livePage("constitution", "Constitution");
    await livePage("about/governance", "Governance", governanceBody(constitution.id));

    await pages.unpublishPage(editor, constitution.id);

    const html = await rendered("about/governance");
    // The sentence survives; only the link goes. That is `withLiveLinks`'s whole
    // contract, and the reason a plain href was the wrong shape here.
    expect(html).toContain("Constitution — the rules the Society agreed for itself.");
    expect(html).not.toContain("/constitution");
    expect(html).not.toContain("data-page-id");

    // The pair: the rail and the hub beside it agree that the page is gone.
    expect(chromeLinkIsLive("/constitution", await pages.livePagePaths())).toBe(false);
  });
});
