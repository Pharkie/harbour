import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// The stored bytes, in memory: renaming a file copies its object to the new name.
const stored = new Map<string, Uint8Array>();
vi.mock("../../src/services/storage.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/storage.js")>();
  return {
    ...actual,
    getObject: async (key: string) => stored.get(key) ?? null,
    putObject: async (key: string, body: Uint8Array) => {
      stored.set(key, body);
      return true;
    },
    deleteObject: async (key: string) => stored.delete(key),
  };
});

const hasDb = await testDbAvailable();

// THE WEBSITE'S PHASE 2 WRITES THROUGH A KEY, through the real middleware as an
// agent reaches them: an old version back into a page's draft, and the file
// library's filing. Each is the staff screen's own save, audited as the key's
// with the person's request; a move that would change who may open a file is
// refused, and what a page shows is held (mcp-website-holds.integration.test.ts).
describe.skipIf(!hasDb)("MCP website writes (integration)", () => {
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
  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
  const fileRow = async (id: string) => (await db.select().from(schema.siteFiles).where(eq(schema.siteFiles.id, id)))[0]!;
  const folderRow = async (id: string) => (await db.select().from(schema.siteFolders).where(eq(schema.siteFolders.id, id)))[0]!;
  const ASK = "Tidy the library as the office asked";

  let history: string, v1: string;
  let minutes: string, policies: string, archive: string, listed: string;
  let loose: string, safeguarding: string, paper: string, sub: string;

  beforeEach(async () => {
    await resetDb();
    const staff = [boss, web, ed];
    await db.insert(schema.members).values(staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })));
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));

    // Minutes is members only; Policies and Archive are open; Listed is shown
    // by a document list on /about/papers.
    [minutes, policies, archive, listed] = (
      await db
        .insert(schema.siteFolders)
        .values([
          { name: "Minutes", membersOnly: true, sortOrder: 0 },
          { name: "Policies", sortOrder: 1 },
          { name: "Archive", sortOrder: 2 },
          { name: "Listed", sortOrder: 3 },
        ])
        .returning()
    ).map((f) => f.id) as [string, string, string, string];
    const file = (title: string, folderId: string | null) => ({
      title,
      folderId,
      storageKey: `website/files/${title.toLowerCase().replace(/ /g, "-")}.pdf`,
      filename: `${title.toLowerCase().replace(/ /g, "-")}.pdf`,
      contentType: "application/pdf",
      sizeBytes: 10,
      year: 2025,
    });
    // Sub sits in Listed, so the page shows its name as a heading.
    [sub] = (await db.insert(schema.siteFolders).values({ name: "Sub", parentId: listed }).returning()).map((f) => f.id) as [string];
    [loose, safeguarding, paper] = (
      await db.insert(schema.siteFiles).values([file("Complaints policy", null), file("Safeguarding", policies), file("Paper one", listed)]).returning()
    ).map((f) => f.id) as [string, string, string];
    stored.clear();
    stored.set("website/files/safeguarding.pdf", new TextEncoder().encode("pdf"));

    const papers = `<div data-block="documents" data-folder="${listed}"></div>`;
    const rows = await db
      .insert(schema.sitePages)
      .values([
        { slug: "about/history", draft: words("A short history"), published: words("A short history"), publishedAt: new Date() },
        { slug: "about/papers", draft: words("Papers", papers), published: words("Papers", papers), publishedAt: new Date() },
      ])
      .returning();
    history = rows[0]!.id;
    [v1] = (
      await db
        .insert(schema.sitePageVersions)
        .values([
          { pageId: history, content: words("A history"), publishedByLabel: "Ada Editor", createdAt: new Date("2026-10-01T09:00:00Z") },
          { pageId: history, content: words("A short history"), publishedByLabel: "Bo Editor", createdAt: new Date("2026-10-02T09:00:00Z") },
        ])
        .returning()
    ).map((v) => v.id) as [string];
  });

  describe("restore_page_version", () => {
    it("puts the version into the draft, the site untouched, audited as the key's with the request", async () => {
      const made = await keyFor(web);
      const done = await call(made.secret, "restore_page_version", { page_id: history, version_id: v1, request: ASK });
      expect(done.isError, done.text).toBe(false);
      expect(done.json()).toMatchObject({ restored: true, id: history, on_site: true });
      const [page] = await db.select().from(schema.sitePages).where(eq(schema.sitePages.id, history));
      expect((page!.draft as { heading: string }).heading).toBe("A history");
      expect((page!.published as { heading: string }).heading).toBe("A short history");
      const [entry] = await audits("website.page_draft_changed");
      expect(entry!.actorLabel).toContain("via key Claude");
      expect(entry!.detail).toMatchObject({ pageId: history, restoredVersionId: v1, viaKey: "Claude", keyRequest: ASK });
    });

    it("on a dry run writes nothing and names the version", async () => {
      const made = await keyFor(web);
      const dry = await call(made.secret, "restore_page_version", { page_id: history, version_id: v1, dry_run: true });
      expect(dry.isError, dry.text).toBe(false);
      expect(dry.json()).toMatchObject({ dry_run: true, written: false, version: { id: v1, on_site_now: false } });
      const [page] = await db.select().from(schema.sitePages).where(eq(schema.sitePages.id, history));
      expect((page!.draft as { heading: string }).heading).toBe("A short history");
      expect(await audits("website.page_draft_changed")).toHaveLength(0);
    });

    it("is refused, dry run too, when the draft holds unpublished changes it would replace", async () => {
      await db.update(schema.sitePages).set({ draft: words("Work in progress") }).where(eq(schema.sitePages.id, history));
      const made = await keyFor(web);
      expect((await call(made.secret, "restore_page_version", { page_id: history, version_id: v1, dry_run: true })).isError).toBe(true);
      expect((await call(made.secret, "restore_page_version", { page_id: history, version_id: v1 })).isError).toBe(true);
      const [page] = await db.select().from(schema.sitePages).where(eq(schema.sitePages.id, history));
      expect((page!.draft as { heading: string }).heading).toBe("Work in progress");
    });

    it("is refused for a key at View, a role with no Website, and a version of another page", async () => {
      const viewOnly = await keyFor(web, { website: "read" });
      expect((await call(viewOnly.secret, "restore_page_version", { page_id: history, version_id: v1 })).isError).toBe(true);
      const noRole = await keyFor(ed);
      expect((await call(noRole.secret, "restore_page_version", { page_id: history, version_id: v1 })).isError).toBe(true);
      const made = await keyFor(web);
      const other = (await db.select().from(schema.sitePages).where(eq(schema.sitePages.slug, "about/papers")))[0]!.id;
      expect((await call(made.secret, "restore_page_version", { page_id: other, version_id: v1 })).isError).toBe(true);
      const [page] = await db.select().from(schema.sitePages).where(eq(schema.sitePages.id, history));
      expect((page!.draft as { heading: string }).heading).toBe("A short history");
    });
  });

  it("restoreVersion answers a malformed version id as not found, not a database error", async () => {
    const { restoreVersion } = await import("../../src/services/site-pages.js");
    await expect(restoreVersion(web, history, "not-a-uuid")).rejects.toMatchObject({ message: "That version no longer exists" });
  });

  describe("organise_files", () => {
    it("renames, dates and moves a file, audited as the key's with the request; a dry run writes nothing", async () => {
      const made = await keyFor(web);
      const dry = await call(made.secret, "organise_files", { act: "change_file", file_id: safeguarding, name: "Safeguarding policy", into: archive, dry_run: true });
      expect(dry.isError, dry.text).toBe(false);
      expect(dry.json()).toMatchObject({ dry_run: true, written: false, changes: [{ field: "name" }, { field: "folder" }] });
      expect(await fileRow(safeguarding)).toMatchObject({ title: "Safeguarding", folderId: policies });

      const done = await call(made.secret, "organise_files", { act: "change_file", file_id: safeguarding, name: "Safeguarding policy", year: 2026, into: archive, request: ASK });
      expect(done.isError, done.text).toBe(false);
      expect(done.json()).toMatchObject({ changed: true, name: { untrusted_member_text: "Safeguarding policy" } });
      expect(await fileRow(safeguarding)).toMatchObject({ title: "Safeguarding policy", filename: "safeguarding-policy.pdf", year: 2026, folderId: archive });
      const [entry] = await audits("website.file_changed");
      expect(entry!.actorLabel).toContain("via key Claude");
      expect(entry!.detail).toMatchObject({ fileId: safeguarding, viaKey: "Claude", keyRequest: ASK });
      // The file is the key's record, so each file counts toward the bulk limit.
      const logged = await db.select({ record: schema.apiKeyRequests.record }).from(schema.apiKeyRequests).where(eq(schema.apiKeyRequests.write, true));
      expect(logged.map((r) => r.record)).toContain(safeguarding);
    });

    it("moves files between open folders that no page lists", async () => {
      const made = await keyFor(web);
      const done = await call(made.secret, "organise_files", { act: "move_files", file_ids: [loose, safeguarding], into: archive });
      expect(done.isError, done.text).toBe(false);
      expect(done.json().moved).toBe(2);
      expect((await fileRow(loose)).folderId).toBe(archive);
      expect(await audits("website.file_changed")).toHaveLength(2);
    });

    it("refuses a move that changes who may open a file", async () => {
      const made = await keyFor(web);
      for (const args of [
        { act: "move_files", file_ids: [safeguarding], into: minutes },
        { act: "change_folder", folder_id: policies, into: minutes },
      ]) {
        const refused = await call(made.secret, "organise_files", args);
        expect(refused.isError, JSON.stringify(args)).toBe(true);
        expect((await call(made.secret, "organise_files", { ...args, dry_run: true })).isError).toBe(true);
      }
      expect(await fileRow(safeguarding)).toMatchObject({ folderId: policies });
      expect((await fileRow(loose)).folderId).toBeNull();
      expect((await folderRow(policies)).parentId).toBeNull();
    });

    it("makes, renames, nests and reorders folders, the changes audited as the key's", async () => {
      const made = await keyFor(web);
      const created = await call(made.secret, "organise_files", { act: "create_folder", name: "2024", into: archive });
      expect(created.isError, created.text).toBe(false);
      const id = created.json().id as string;
      expect(await folderRow(id)).toMatchObject({ name: "2024", parentId: archive });
      const logged = await db.select({ record: schema.apiKeyRequests.record }).from(schema.apiKeyRequests).where(eq(schema.apiKeyRequests.write, true));
      expect(logged.map((r) => r.record)).toContain(id);

      // An open folder into another open one no page lists: nothing public changes.
      const moved = await call(made.secret, "organise_files", { act: "change_folder", folder_id: policies, name: "Policies and papers", into: archive, request: ASK });
      expect(moved.isError, moved.text).toBe(false);
      expect(await folderRow(policies)).toMatchObject({ name: "Policies and papers", parentId: archive });
      const order = await call(made.secret, "organise_files", { act: "change_folder", folder_id: policies, order: "up" });
      expect(order.isError, order.text).toBe(false);
      expect((await folderRow(policies)).sortOrder).toBeLessThan((await folderRow(id)).sortOrder);
      const trail = await audits("website.folder_changed");
      expect(trail).toHaveLength(3);
      for (const a of trail) expect(a.actorLabel).toContain("via key Claude");
      expect(trail.some((a) => (a.detail as { keyRequest?: string }).keyRequest === ASK)).toBe(true);
    });

    it("is refused for a key at View and a role with no Website", async () => {
      const viewOnly = await keyFor(web, { website: "read" });
      expect((await call(viewOnly.secret, "organise_files", { act: "create_folder", name: "New" })).isError).toBe(true);
      const noRole = await keyFor(ed);
      expect((await call(noRole.secret, "organise_files", { act: "move_files", file_ids: [loose], into: archive })).isError).toBe(true);
      expect(await db.select().from(schema.siteFolders)).toHaveLength(5);
      expect((await fileRow(loose)).folderId).toBeNull();
    });
  });
});
