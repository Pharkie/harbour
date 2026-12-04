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

// The superadmins' alerts, read rather than sent.
const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async () => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/system-emails.js")>()),
  sendSystemEmail,
}));

// The library read that works out whether a call is held, counted.
const { fileLibrary } = vi.hoisted(() => ({ fileLibrary: vi.fn() }));
vi.mock("../../src/services/agent-website.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/agent-website.js")>();
  fileLibrary.mockImplementation(actual.fileLibrary);
  return { ...actual, fileLibrary };
});

const hasDb = await testDbAvailable();

const carries = (facts: string | null | undefined, ...parts: string[]) => {
  for (const p of parts) expect(facts, p).toContain(p);
};

// THE WEBSITE'S PHASE 3a WRITES THROUGH A KEY (services/agent-website.ts),
// through the real middleware as an agent reaches them: a page's address,
// taking it off the site, deleting it, stopping an old address forwarding,
// and the files the site shows. Each refused where the role or the key lacks
// it, held with what it changes and what stops working, run once the owner
// allows it, left alone when refused, and asked again when what it acts on
// changed in between.
describe.skipIf(!hasDb)("MCP website holds (integration)", () => {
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
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  const web = { id: "00000000-0000-0000-0000-0000000000f1", role: "website_editor" as const, roles: ["website_editor"] as const };
  type Staff = typeof boss | typeof ed | typeof web;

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

  const alerts = () => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === "api-key-alert").map((c) => ((c as unknown[])[2] as { vars: { what: string } }).vars.what);
  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
  const pageRow = async (id: string) => (await db.select().from(schema.sitePages).where(eq(schema.sitePages.id, id)))[0];

  const words = (heading: string, body = "<p>x</p>") => ({ title: heading, heading, description: "", body });
  let about: string, history: string, timeline: string, papers: string, idea: string, redirect: string, paper: string, listed: string;

  beforeEach(async () => {
    sendSystemEmail.mockClear();
    await resetDb();
    const staff = [boss, ed, web];
    await db.insert(schema.members).values(staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })));
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));

    [listed] = (await db.insert(schema.siteFolders).values({ name: "Listed" }).returning()).map((f) => f.id) as [string];
    const live = (slug: string, heading: string, body?: string) => ({ slug, draft: words(heading, body), published: words(heading, body), publishedAt: new Date() });
    const rows = await db.insert(schema.sitePages).values([live("about", "About"), live("about/history", "A short history"), live("about/history/timeline", "Timeline")]).returning();
    [about, history, timeline] = rows.map((r) => r.id) as [string, string, string];
    const linking = `<p><a href="/about/history" data-page-id="${history}">history</a></p><div data-block="documents" data-folder="${listed}"></div>`;
    [papers] = (await db.insert(schema.sitePages).values(live("about/papers", "Papers", linking)).returning()).map((r) => r.id) as [string];
    [idea] = (await db.insert(schema.sitePages).values({ slug: "about/idea", draft: words("An idea") }).returning()).map((r) => r.id) as [string];
    const [top] = await db.insert(schema.siteNavEntries).values({ root: "menu", position: 0, kind: "page", pageId: about }).returning();
    const [mid] = await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: top!.id, position: 0, kind: "page", pageId: history }).returning();
    await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: mid!.id, position: 0, kind: "page", pageId: timeline });
    [redirect] = (await db.insert(schema.sitePageRedirects).values({ fromSlug: "about/old-history", pageId: history }).returning()).map((r) => r.id) as [string];
    [paper] = (
      await db
        .insert(schema.siteFiles)
        .values({ title: "Paper one", folderId: listed, storageKey: "website/files/paper-one.pdf", filename: "paper-one.pdf", contentType: "application/pdf", sizeBytes: 10, year: 2025 })
        .returning()
    ).map((f) => f.id) as [string];
    stored.clear();
    stored.set("website/files/paper-one.pdf", new TextEncoder().encode("pdf"));
  });

  it("refuses every one to a key at View and to a role with no Website, holding nothing", async () => {
    for (const made of [await keyFor(web, { website: "read" }), await keyFor(ed)]) {
      for (const [name, args] of [
        ["move_page", { page_id: history, address: "about/our-history" }],
        ["unpublish_page", { page_id: history }],
        ["delete_page", { page_id: papers }],
        ["stop_redirect", { redirect_id: redirect }],
        ["organise_files", { act: "change_file", file_id: paper, name: "Paper 1" }],
      ] as const) {
        expect((await call(made.secret, name, args)).isError, name).toBe(true);
      }
    }
    expect((await pageRow(history))!.slug).toBe("about/history");
  });

  it("refuses, before it runs, a file or folder name that hides a character the owner cannot see", async () => {
    const made = await keyFor(web);
    for (const args of [
      { act: "change_file", file_id: paper, name: "Paper\u200Bone" },
      { act: "create_folder", name: "Papers\u202E", into: listed },
      { act: "change_folder", folder_id: listed, name: "Lis\u2066ted" },
    ]) {
      const res = await call(made.secret, "organise_files", args);
      expect(res.isError, args.act).toBe(true);
      expect(res.text).toContain("hidden character");
    }
    const [row] = await db.select().from(schema.siteFiles).where(eq(schema.siteFiles.id, paper));
    expect(row!.title).toBe("Paper one");
  });

  it("refuses a key over its per-minute limit before reading the library to see whether the call is held", async () => {
    const made = await keyFor(web);
    const { API_KEY_LIMITS } = await import("../../src/lib/api-key-limits.js");
    const [key] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.name, "Claude"));
    await db.insert(schema.apiKeyRequests).values(Array.from({ length: API_KEY_LIMITS.requestsPerMinute }, () => ({ keyId: key!.id, method: "GET", path: "/api/mcp", write: false, sensitive: false, record: null })));
    fileLibrary.mockClear();
    const res = await call(made.secret, "organise_files", { act: "change_file", file_id: paper, name: "Paper 1" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("requests in a minute");
    expect(fileLibrary).not.toHaveBeenCalled();
  });
});
