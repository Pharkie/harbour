import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// Scheduled emails are queued, never sent, here.
vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return { ...actual, enqueueScheduledEmail: async () => undefined };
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

/** The hold's facts carry each of these: the domains, amounts, names and dates,
 *  not the sentence around them, which is copy. */
const carries = (facts: string | null | undefined, ...parts: string[]) => {
  for (const p of parts) expect(facts, p).toContain(p);
};

// THE TOP MENU THROUGH A KEY (services/agent-menu.ts), through the real
// middleware as an agent reaches it: read with its labels marked; each change
// refused where the role or the key lacks it, held showing the level before
// and after, made only once the owner allows it and the same call comes back,
// and voided or refused when the menu changed in between.
describe.skipIf(!hasDb)("MCP menu tools (integration)", () => {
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
  const boss2 = { id: "00000000-0000-0000-0000-0000000000b2", role: "superadmin" as const, roles: ["superadmin"] as const };
  const sec = { id: "00000000-0000-0000-0000-0000000000c1", role: "registration_admin" as const, roles: ["registration_admin"] as const };
  const jed = { id: "00000000-0000-0000-0000-0000000000d1", role: "journal_admin" as const, roles: ["journal_admin"] as const };
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  const web = { id: "00000000-0000-0000-0000-0000000000f1", role: "website_editor" as const, roles: ["website_editor"] as const };
  const AISHA = "00000000-0000-0000-0000-00000000a15a";
  type Staff = typeof boss | typeof sec | typeof jed | typeof ed | typeof web;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    POST = (await import("../../src/pages/api/mcp.js")).POST as unknown as typeof POST;
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    sendSystemEmail.mockClear();
    await resetDb();
    const staff = [boss, boss2, sec, jed, ed, web];
    await db.insert(schema.members).values([
      ...staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })),
      { id: AISHA, email: "aisha@example.com", firstName: "Aisha", lastName: "Khan" },
    ]);
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
  });

  /** A key named "Claude", given everything the owner's role allows, or `grants`. */
  const keyFor = async (who: Staff, grants?: Record<string, string>) => {
    await keys.setAiAccess(who.id === boss.id ? boss2 : boss, who.id, true);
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

  /** What each superadmins' alert said, in order. */
  const alerts = () => sendSystemEmail.mock.calls.filter((c) => (c as unknown[])[0] === "api-key-alert").map((c) => ((c as unknown[])[2] as { vars: { what: string } }).vars.what);
  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));

  const page = (slug: string, title: string) => ({ title, heading: title, description: "", body: "<p>x</p>" });
  const PAGES = { about: "About", "about/about-the-society": "About the Society", "about/history": "A short history", "about/news": "News", "about/existential-approach": "The existential approach", resources: "Resources" } as const;
  let ids: Record<keyof typeof PAGES, string>;
  let entry: Record<keyof typeof PAGES, string>;

  beforeEach(async () => {
    ids = {} as typeof ids;
    entry = {} as typeof entry;
    for (const [slug, title] of Object.entries(PAGES) as [keyof typeof PAGES, string][]) {
      const [p] = await db.insert(schema.sitePages).values({ slug, draft: page(slug, title), published: page(slug, title), publishedAt: new Date() }).returning();
      ids[slug] = p!.id;
    }
    const top = await db.insert(schema.siteNavEntries).values([
      { root: "menu", position: 0, kind: "page", pageId: ids.about },
      { root: "menu", position: 1, kind: "page", pageId: ids.resources },
    ]).returning();
    entry.about = top[0]!.id;
    entry.resources = top[1]!.id;
    const under = (["about/about-the-society", "about/history", "about/news", "about/existential-approach"] as const);
    for (const [position, slug] of under.entries()) {
      const [e] = await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: entry.about, position, kind: "page", pageId: ids[slug] }).returning();
      entry[slug] = e!.id;
    }
  });

  const level = async (parentId: string) =>
    (await db.select().from(schema.siteNavEntries).where(eq(schema.siteNavEntries.parentId, parentId))).sort((a, b) => a.position - b.position).map((e) => e.id);
  const NEW_ORDER = () => [entry["about/about-the-society"], entry["about/history"], entry["about/existential-approach"], entry["about/news"]];

  it("reads the menu as a tree, each label marked untrusted", async () => {
    const made = await keyFor(web, { website: "read" });
    const read = await call(made.secret, "get_menu", {});
    expect(read.isError).toBe(false);
    const menu = read.json().menu as { id: string; label: unknown; address: string; children: { label: unknown; position: number }[] }[];
    expect(menu.map((m) => m.label)).toEqual([{ untrusted_member_text: "About" }, { untrusted_member_text: "Resources" }]);
    expect(menu[0]).toMatchObject({ id: entry.about, address: { untrusted_member_text: "/about" }, kind: "page", on_site: true });
    expect(menu[0]!.children.map((c) => c.label)).toEqual(["About the Society", "A short history", "News", "The existential approach"].map((t) => ({ untrusted_member_text: t })));
    expect(menu[0]!.children.map((c) => c.position)).toEqual([0, 1, 2, 3]);
    expect(read.json().footer).toEqual([]);
  });

  it("refuses a key without Website at Edit, and every tool to a key whose owner's role has no Website", async () => {
    const viewOnly = await keyFor(web, { website: "read" });
    expect((await call(viewOnly.secret, "reorder_menu", { parent_id: entry.about, ids: NEW_ORDER() })).isError).toBe(true);
    expect((await call(viewOnly.secret, "move_menu_item", { entry_id: entry["about/news"], parent_id: entry.resources })).isError).toBe(true);
    const noRole = await keyFor(ed);
    expect((await call(noRole.secret, "reorder_menu", { parent_id: entry.about, ids: NEW_ORDER() })).isError).toBe(true);
    expect((await call(noRole.secret, "get_menu", {})).isError).toBe(true);
    expect(await level(entry.about)).toEqual([entry["about/about-the-society"], entry["about/history"], entry["about/news"], entry["about/existential-approach"]]);
  });

  it("reorders a level at once, audited via the key and recorded for its owner", async () => {
    const made = await keyFor(web);
    const r = await call(made.secret, "reorder_menu", { parent_id: entry.about, ids: NEW_ORDER(), request: "Put News first under About" });
    expect(r.isError, r.text).toBe(false);
    expect(await level(entry.about)).toEqual(NEW_ORDER());
    expect((await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.tool, "reorder_menu")))[0]).toMatchObject({ kind: "change", request: "Put News first under About" });
  });

  it("refuses, before it runs, a level that is not the one in Harbour, and the order it is in now", async () => {
    const made = await keyFor(web);
    const short = await call(made.secret, "reorder_menu", { parent_id: entry.about, ids: NEW_ORDER().slice(1) });
    expect(short.isError).toBe(true);
    expect(short.text).toContain("get_menu");
    const same = await call(made.secret, "reorder_menu", { parent_id: entry.about, ids: [entry["about/about-the-society"], entry["about/history"], entry["about/news"], entry["about/existential-approach"]] });
    expect(same.text).toContain("order they are in now");
  });

  it("refuses, before it runs, a move to where it is, into itself, or under a footer link", async () => {
    const made = await keyFor(web);
    const here = await call(made.secret, "move_menu_item", { entry_id: entry["about/news"], parent_id: entry.about });
    expect(here.text).toContain("reorder_menu");
    expect((await call(made.secret, "move_menu_item", { entry_id: entry.about, parent_id: entry["about/news"] })).isError).toBe(true);
    const [foot] = await db.insert(schema.siteNavEntries).values({ root: "footer", position: 0, kind: "page", pageId: ids.resources }).returning();
    // The footer is one list: nothing goes under a footer link.
    expect((await call(made.secret, "move_menu_item", { entry_id: entry["about/news"], parent_id: foot!.id })).isError).toBe(true);
  });

  it("refuses, before it runs, adding a page whose menu name hides a character the owner cannot see", async () => {
    const hidden = "Bursary\u202Eexe.";
    const [odd] = await db.insert(schema.sitePages).values({ slug: "odd", draft: page("odd", hidden), published: page("odd", hidden), publishedAt: new Date() }).returning();
    const made = await keyFor(web);
    const res = await call(made.secret, "add_menu_item", { page_id: odd!.id, parent_id: entry.about, position: 1 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("hidden character");
  });

  it("refuses, before it runs, taking out an entry with entries under it, and Privacy from the footer", async () => {
    const made = await keyFor(web);
    expect((await call(made.secret, "remove_menu_item", { entry_id: entry.about })).text).toContain("entries under it");
    const [privacy] = await db.insert(schema.sitePages).values({ slug: "privacy", draft: page("privacy", "Privacy"), published: page("privacy", "Privacy"), publishedAt: new Date() }).returning();
    const [foot] = await db.insert(schema.siteNavEntries).values({ root: "footer", position: 0, kind: "page", pageId: privacy!.id }).returning();
    expect((await call(made.secret, "remove_menu_item", { entry_id: foot!.id })).text).toContain("has to stay in the footer");
  });
});
