import * as OTPAuth from "otpauth";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

const hasDb = await testDbAvailable();

// THE WEBSITE'S PHASE 1 READS THROUGH A KEY, through the real middleware as an
// agent reaches them: a page's versions, what links to it, the redirects and
// the file library. Each answers the staff screen's facts, with typed text
// marked, and is refused for a role without Website and a key without it.
describe.skipIf(!hasDb)("MCP website reads (integration)", () => {
  type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let onRequest: Handler;
  let POST: (context: unknown) => Promise<Response>;

  const SECRET = "JBSWY3DPEHPK3PXP";
  const code = async () => {
    await db.update(schema.memberTwoFactor).set({ lastStepUp: null });
    return new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(SECRET) }).generate();
  };
  const boss = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const, roles: ["superadmin"] as const };
  const web = { id: "00000000-0000-0000-0000-0000000000f1", role: "website_editor" as const, roles: ["website_editor"] as const };
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  type Staff = typeof boss | typeof web | typeof ed;
  const M = (text: string) => ({ untrusted_member_text: text });

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    POST = (await import("../../src/pages/api/mcp.js")).POST as unknown as typeof POST;
  });
  afterAll(async () => resetDb());

  const keyFor = async (who: Staff, grants?: Record<string, string>) => {
    await keys.setAiAccess(boss, who.id, true);
    const all = Object.fromEntries(
      KEY_CAPABILITIES.flatMap((c) => {
        const g = grantOf(who, c);
        const l = typeof g === "string" ? g : g.level;
        return l === "none" ? [] : [[c, l]];
      }),
    );
    return keys.createApiKey(who, { name: "Claude", code: await code(), grants: grants ?? all });
  };

  const cookies = { get: () => undefined, has: () => false, set: () => {}, delete: () => {} };
  type ToolAnswer = { isError: boolean; text: string; json: () => Record<string, unknown> };
  async function call(secret: string, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    const url = new URL("http://localhost/api/mcp");
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${secret}` };
    const request = new Request(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const context = { request, url, cookies, locals: {} };
    const res = await onRequest(context, () => POST(context));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    const text = body.result.content[0]!.text;
    return { isError: body.result.isError === true, text, json: () => JSON.parse(text) as Record<string, unknown> };
  }

  const words = (heading: string, body = "<p>x</p>") => ({ title: heading, heading, description: "", body });
  let about: string, history: string, news: string, draft: string;
  let minutes: string, policies: string, inner: string, agm: string, loose: string;
  let v1: string, v2: string;

  beforeEach(async () => {
    await resetDb();
    const staff = [boss, web, ed];
    await db.insert(schema.members).values(staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })));
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));

    // Folders: Minutes (members only) with Inner under it, and Policies.
    [minutes, policies] = (await db.insert(schema.siteFolders).values([{ name: "Minutes", membersOnly: true, sortOrder: 0 }, { name: "Policies", sortOrder: 1 }]).returning()).map((f) => f.id) as [string, string];
    [inner] = (await db.insert(schema.siteFolders).values({ name: "Inner", parentId: minutes }).returning()).map((f) => f.id) as [string];
    const file = (title: string, folderId: string | null, sizeBytes: number) => ({
      title,
      folderId,
      storageKey: `k-${title}`,
      filename: `${title.toLowerCase().replace(/ /g, "-")}.pdf`,
      contentType: "application/pdf",
      sizeBytes,
      year: 2025,
    });
    [agm, loose] = (await db.insert(schema.siteFiles).values([file("AGM minutes", inner, 2048), file("Complaints policy", null, 1024)]).returning()).map((f) => f.id) as [string, string];
    await db.insert(schema.siteFiles).values(file("Safeguarding", policies, 4096));

    const pub = (slug: string, heading: string, body?: string) => ({ slug, draft: words(heading, body), published: words(heading, body), publishedAt: new Date() });
    const rows = await db
      .insert(schema.sitePages)
      .values([pub("about", "About"), pub("about/history", "A short history"), pub("about/news", "News"), { slug: "about/draft", draft: words("Draft page") }])
      .returning();
    [about, history, news, draft] = rows.map((r) => r.id) as [string, string, string, string];
    // News links to History in its words, and to the loose file.
    await db
      .update(schema.sitePages)
      .set({ published: words("News", `<p><a data-page-id="${history}" href="/about/history">history</a> <a href="/api/website/document/${loose}">policy</a></p>`) })
      .where((await import("drizzle-orm")).eq(schema.sitePages.id, news));
    const top = await db.insert(schema.siteNavEntries).values({ root: "menu", position: 0, kind: "page", pageId: about }).returning();
    await db.insert(schema.siteNavEntries).values([
      { root: "menu", parentId: top[0]!.id, position: 0, kind: "page", pageId: history },
      { root: "footer", position: 0, kind: "page", pageId: history },
    ]);

    [v1, v2] = (
      await db
        .insert(schema.sitePageVersions)
        .values([
          { pageId: history, content: words("A history"), publishedByLabel: "Ada Editor", createdAt: new Date("2026-10-01T09:00:00Z") },
          { pageId: history, content: words("A short history"), publishedByLabel: "Bo Editor", createdAt: new Date("2026-10-02T09:00:00Z") },
        ])
        .returning()
    ).map((v) => v.id) as [string, string];

    await db.insert(schema.sitePageRedirects).values([
      { fromSlug: "history-of-the-sea", pageId: history, createdAt: new Date("2026-10-03T09:00:00Z") },
      { fromSlug: "old-draft", pageId: draft, createdAt: new Date("2026-10-04T09:00:00Z") },
    ]);
  });

  it("lists a page's versions newest first, the live one marked and who published it marked untrusted", async () => {
    const made = await keyFor(web, { website: "read" });
    const read = await call(made.secret, "page_versions", { page_id: history });
    expect(read.isError, read.text).toBe(false);
    expect(read.json().versions).toEqual([
      { id: v2, when: "2026-10-02T09:00:00.000Z", published_by: M("Bo Editor"), on_site_now: true },
      { id: v1, when: "2026-10-01T09:00:00.000Z", published_by: M("Ada Editor"), on_site_now: false },
    ]);
    expect((await call(made.secret, "page_versions", { page_id: "00000000-0000-0000-0000-00000000dead" })).isError).toBe(true);
  });

  it("says what points at a page: linking pages, the top-menu label, every place in the navigation, the pages under it", async () => {
    const made = await keyFor(web, { website: "read" });
    const here = (await call(made.secret, "page_links_here", { page_id: history })).json();
    expect(here.linked_from_pages).toEqual([M("/about/news")]);
    expect(here.top_menu_label).toBeNull();
    expect((here.in_navigation as { kind: string }[]).map((n) => n.kind)).toEqual(["menu", "footer"]);
    const top = (await call(made.secret, "page_links_here", { page_id: about })).json();
    expect(top.top_menu_label).toEqual(M("About"));
    expect(top.would_come_off_with_it).toEqual([{ id: history, name: M("A short history") }]);
  });

  it("lists every redirect with where it goes and whether it works, or one page's", async () => {
    const made = await keyFor(web, { website: "read" });
    const all = (await call(made.secret, "website_redirects", {})).json();
    expect(all.total).toBe(2);
    expect(all.redirects).toMatchObject([
      { from: M("/old-draft"), to: { id: draft, address: M("/about/draft"), heading: M("Draft page") }, works: false },
      { from: M("/history-of-the-sea"), to: { id: history }, works: true, date: "2026-10-03T09:00:00.000Z" },
    ]);
    expect((await call(made.secret, "website_redirects", { query: "history" })).json().total).toBe(1);
    const one = (await call(made.secret, "website_redirects", { page_id: history })).json();
    expect(one.redirects).toMatchObject([{ from: M("/history-of-the-sea") }]);
    expect(one.to).toMatchObject({ id: history, on_site: true });
  });

  it("lists the folder tree and files, members only carried down, and where each file shows", async () => {
    const made = await keyFor(web, { website: "read" });
    const lib = (await call(made.secret, "website_files", {})).json();
    type F = { id: string; name: unknown; members_only: boolean; files: number; folders: F[] };
    const folders = lib.folders as F[];
    expect(folders.map((f) => [f.name, f.members_only])).toEqual([[M("Minutes"), true], [M("Policies"), false]]);
    expect(folders[0]!.folders).toMatchObject([{ id: inner, name: M("Inner"), members_only: true, files: 1 }]);
    expect(lib.total).toBe(3);
    const files = lib.files as { id: string; members_only: boolean; used_on: unknown[]; folder: unknown; size_bytes: number; kind: string }[];
    expect(files.find((f) => f.id === agm)).toMatchObject({ members_only: true, folder: { id: inner, name: M("Inner") }, size_bytes: 2048, kind: "pdf" });
    expect(files.find((f) => f.id === loose)).toMatchObject({ members_only: false, folder: null, used_on: [M("/about/news")] });
    const unfiled = (await call(made.secret, "website_files", { folder: "unfiled" })).json();
    expect((unfiled.files as { id: string }[]).map((f) => f.id)).toEqual([loose]);
    const inPrivate = (await call(made.secret, "website_files", { folder: minutes })).json();
    expect(inPrivate.total).toBe(0);
    expect((await call(made.secret, "website_files", { query: "safeguard" })).json().total).toBe(1);
  });

  it("refuses each read to a key without Website, and to a key whose owner's role has none", async () => {
    const noGrant = await keyFor(boss, { events: "read" });
    const noRole = await keyFor(ed);
    for (const secret of [noGrant.secret, noRole.secret]) {
      expect((await call(secret, "page_versions", { page_id: history })).isError).toBe(true);
      expect((await call(secret, "page_links_here", { page_id: history })).isError).toBe(true);
      expect((await call(secret, "website_redirects", {})).isError).toBe(true);
      expect((await call(secret, "website_files", {})).isError).toBe(true);
    }
  });
});
