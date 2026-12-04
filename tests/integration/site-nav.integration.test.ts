import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { NAV_MAX_ITEMS } from "../../src/lib/site-nav.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The public site's TOP MENU. Its contents are data; the footer stays coded.
// docs/website-editing.md carries the boundary.
describe.skipIf(!hasDb)("the site's top menu (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let nav: typeof import("../../src/services/site-nav.js");
  let pages: typeof import("../../src/services/site-pages.js");

  const editorId = "00000000-0000-0000-0000-0000000000f1";
  const editor = { id: editorId, role: "website_editor" as const };

  /** A published page to point the menu at. */
  const publishedPage = async (slug: string, heading: string): Promise<string> => {
    const page = await pages.createPage(editor, { slug, title: heading, heading });
    await pages.publishPage(editor, page.id);
    return page.id;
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
    await db.insert(schema.members).values({ id: editorId, email: "menu-editor@example.com", firstName: "Ed", lastName: "Itor" });
  });

  // ── The public read ───────────────────────────────────────────────────────

  it("renders what is in the table, in order, each page by its own name", async () => {
    const id = await publishedPage("supervision-guidance", "Supervision guidance");
    await nav.setNav(editor, [{ slug: "find-a-therapist" }, { pageId: id }]);
    expect(await nav.publicNav()).toEqual([
      { href: "/find-a-therapist", label: "Find a therapist" },
      { href: "/supervision-guidance", label: "Supervision guidance" },
    ]);
  });

  // ── The write ─────────────────────────────────────────────────────────────

  it("🛑 refuses more items than the row can hold, in the SERVICE", async () => {
    // The cap is a layout guarantee, so hiding the control is not enough: an
    // eighth item wraps the designed header, and the person who added it would
    // not see that until they looked at the site on a laptop.
    const ids = [];
    for (let i = 0; i <= NAV_MAX_ITEMS; i++) ids.push(await publishedPage(`menu-page-${i}`, `Page ${i}`));
    await expect(nav.setNav(editor, ids.map((id) => ({ pageId: id })))).rejects.toThrow(new RegExp(`holds ${NAV_MAX_ITEMS} items`));
    // …and nothing was written. A cap that half-applies is worse than no cap.
    expect(await nav.listNav(editor)).toEqual([]);
  });

  it("🛑 refuses a page that is not on the site", async () => {
    // The picker offers published pages only; this is the other end of the same
    // guarantee, for a draft that arrives by a route the picker did not take.
    const draft = await pages.createPage(editor, { slug: "not-yet", title: "Not yet", heading: "Not yet" });
    await expect(nav.setNav(editor, [{ pageId: draft.id }])).rejects.toThrow(/isn't on the site/);
  });

  // ── The guard ─────────────────────────────────────────────────────────────

  it("🛑 will not let a page in the menu be deleted", async () => {
    // A delete has no Publish to undo it, and would take the entry with it.
    const id = await publishedPage("supervision-guidance", "Supervision guidance");
    await nav.setNav(editor, [{ pageId: id }]);
    await expect(pages.deletePage(editor, id)).rejects.toThrow(
      "“Supervision guidance” is in the top menu, so this page can't be deleted. Move it out of the menu first (Website → Pages).",
    );
  });

  it("🛑 follows a page that changes its address, because it points at the ROW", async () => {
    // The rule the internal-link block already follows. Storing the address
    // would have left the menu pointing at a redirect at best and at nothing at
    // worst, and nobody would have noticed until a visitor clicked it.
    const id = await publishedPage("supervision-guidance", "Supervision guidance");
    await nav.setNav(editor, [{ pageId: id }]);
    await pages.movePage(editor, id, "about/supervision-guidance");
    expect(await nav.publicNav()).toEqual([{ href: "/about/supervision-guidance", label: "Supervision guidance" }]);
  });

  it("records the whole menu in the audit trail, not just that it changed", async () => {
    const id = await publishedPage("supervision-guidance", "Supervision guidance");
    await nav.setNav(editor, [{ pageId: id }]);
    const rows = await db.select().from(schema.auditLog);
    const entry = rows.find((r) => r.action === "website.menu_changed");
    expect(entry, "the menu change was not audited").toBeTruthy();
    // 🛑 THE ADDRESS, NOT THE PAGE ID. A uuid in an audit trail is a lookup
    // somebody has to do by hand at the worst possible moment.
    expect(entry!.detail).toEqual({ menu: ["/supervision-guidance"] });
  });
});
