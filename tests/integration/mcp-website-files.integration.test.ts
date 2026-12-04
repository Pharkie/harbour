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

const hasDb = await testDbAvailable();

const carries = (facts: string | null | undefined, ...parts: string[]) => {
  for (const p of parts) expect(facts, p).toContain(p);
};

// THE WEBSITE'S PHASE 3b WRITES THROUGH A KEY (services/agent-website-files.ts),
// through the real middleware as an agent reaches them: a file deleted, and a
// folder made members only, opened or deleted. Each refused where the role or
// the key lacks it, held with every file whose access changes and every page,
// event and email that shows or links to it, run once the owner allows it,
// and asked again when what it acts on changed in between.
describe.skipIf(!hasDb)("MCP website files holds (integration)", () => {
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
  const fileRow = async (id: string) => (await db.select().from(schema.siteFiles).where(eq(schema.siteFiles.id, id)))[0];
  const folderRow = async (id: string) => (await db.select().from(schema.siteFolders).where(eq(schema.siteFolders.id, id)))[0];
  let listed: string, archive: string, paper: string, issue: string, placed: string;

  beforeEach(async () => {
    sendSystemEmail.mockClear();
    await resetDb();
    const staff = [boss, ed, web];
    await db.insert(schema.members).values(staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })));
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    [listed] = (await db.insert(schema.siteFolders).values({ name: "Listed" }).returning()).map((f) => f.id) as [string];
    [archive] = (await db.insert(schema.siteFolders).values({ name: "Archive", parentId: listed, membersOnly: true }).returning()).map((f) => f.id) as [string];
    const pdf = (title: string, folderId: string | null, key: string) => ({ title, folderId, storageKey: key, filename: `${key}.pdf`, contentType: "application/pdf", sizeBytes: 10 });
    [paper, issue, placed] = (
      await db.insert(schema.siteFiles).values([pdf("Paper one", listed, "paper-one"), pdf("Issue one", archive, "issue-one"), pdf("Placed", null, "placed")]).returning()
    ).map((f) => f.id) as [string, string, string];
    const live = (slug: string, heading: string, body: string) => ({ slug, draft: words(heading, body), published: words(heading, body), publishedAt: new Date() });
    await db.insert(schema.sitePages).values([
      live("about/papers", "Papers", `<div data-block="documents" data-folder="${listed}"></div>`),
      live("about/placed", "Placed", `<p><a href="/api/website/document/${placed}">placed</a></p>`),
    ]);
    const link = (id: string) => `<p><a href="https://example.org/api/website/document/${id}">read it</a></p>`;
    await db.insert(schema.emailCampaigns).values({ subject: "October news", status: "sent", blocks: [{ type: "text", text: link(paper) }] as never });
    const [leeds] = await db
      .insert(schema.events)
      .values({ slug: "leeds", title: "Leeds workshop", category: "workshop", startsAt: new Date(Date.now() + 864e5 * 30), published: true, description: link(paper) + link(issue), speakers: [{ name: "A. Speaker", bio: link(paper), imageId: null }] })
      .returning();
    await db.insert(schema.eventRecordings).values({ eventId: leeds!.id, label: "Talk", url: `https://example.org/api/website/document/${paper}`, visibility: "public", position: 0 });
    await db.insert(schema.journalArticles).values({ title: "On papers", slug: "on-papers", access: "open", abstract: link(paper), publishedAt: new Date() });
    await db.insert(schema.journalArticles).values({ title: "Forthcoming", slug: "forthcoming", access: "open", abstract: link(paper) });
    await db.insert(schema.emailCampaigns).values({ subject: "Secret plans", status: "draft", blocks: [{ type: "text", text: link(paper) }] as never });
    stored.clear();
    for (const k of ["paper-one", "issue-one", "placed"]) stored.set(k, new TextEncoder().encode("pdf"));
  });

  it("refuses both to a key at View and to a role with no Website, holding nothing", async () => {
    for (const made of [await keyFor(web, { website: "read" }), await keyFor(ed)]) {
      for (const [name, args] of [
        ["delete_file", { file_id: paper }],
        ["folder_access", { folder_id: archive, act: "members_only", members_only: false }],
        ["folder_access", { folder_id: archive, act: "delete" }],
      ] as const) {
        const res = await call(made.secret, name, args);
        expect(res.isError, name).toBe(true);
        expect(res.text, name).not.toContain("Paper one");
      }
    }
    expect(await fileRow(paper)).toBeDefined();
    expect((await folderRow(archive))!.membersOnly).toBe(true);
  });

  it("names on the Files screen's delete warning what else links to a file", async () => {
    const media = await import("../../src/services/site-media.js");
    // A website editor: what their role reads is named, the rest said plainly.
    const lines = await media.fileLinkLines(web as never, paper);
    expect(lines).toEqual(expect.arrayContaining(["a sent email", "a draft email", "the event page /events/leeds", "the journal article “On papers”", "a journal article not on the site", "a recording on /events/leeds", "a speaker's bio on /events/leeds"]));
    expect(lines.join(" ")).not.toMatch(/October news|Secret plans|Forthcoming/);
    // A superadmin reads every section, so every name.
    expect(await media.fileLinkLines(boss as never, paper)).toEqual(expect.arrayContaining(["the sent email “October news”", "the draft email “Secret plans”", "the journal article “Forthcoming” (not on the site)"]));
    // Website at Edit: a role without it is refused.
    await expect(media.fileLinkLines(ed as never, paper)).rejects.toThrow();
    await expect(media.fileLinkLines({ id: web.id, role: "member" } as never, paper)).rejects.toThrow();
  });
});
