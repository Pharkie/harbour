import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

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

// THE HOMEPAGE'S NAMED FIELDS, A SECTION OFFLINE AND THE WHOLE SITE OFFLINE
// THROUGH A KEY (services/agent-website.ts), through the real middleware as an
// agent reaches them. Each refused where the role or the key lacks it, held
// both ways with what the public loses, run once the owner allows it, and
// asked again when what it acts on changed in between. 🛑 And the MCP
// endpoint keeps answering while the site or a section is offline, so the
// key that took it down can put it back.
describe.skipIf(!hasDb)("MCP website offline and named fields (integration)", () => {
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

  const words = (heading: string, fields: Record<string, string> = {}) => ({ title: heading, heading, description: "", body: "", fields });
  let home: string, about: string, guide: string;

  /** A visitor's request through the middleware, signed out. */
  async function visit(path: string): Promise<number> {
    const url = new URL(`http://localhost${path}`);
    const request = new Request(url, { method: "GET" });
    const res = await onRequest({ request, url, cookies, locals: {} }, async () => new Response("ok", { status: 200 }));
    return res.status;
  }

  beforeEach(async () => {
    sendSystemEmail.mockClear();
    await resetDb();
    const staff = [boss, ed, web];
    await db.insert(schema.members).values(staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })));
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    const live = (slug: string, heading: string, fields?: Record<string, string>) => ({ slug, draft: words(heading, fields), published: words(heading, fields), publishedAt: new Date() });
    const rows = await db.insert(schema.sitePages).values([live("", "Home", { heroHeading: "Welcome to the\nSociety" }), live("about", "About"), live("journal/guidelines", "Guidelines for authors")]).returning();
    [home, about, guide] = rows.map((r) => r.id) as [string, string, string];
    const [journal] = await db.insert(schema.siteNavEntries).values({ root: "menu", position: 0, kind: "route", target: "journal", label: "Journal" }).returning();
    await db.insert(schema.siteNavEntries).values({ root: "menu", parentId: journal!.id, position: 0, kind: "page", pageId: guide });
  });

  const settings = () => import("../../src/services/settings.js");

  describe("change_named_page", () => {
    it("refuses a key at View, a role with no Website, a page of words, an unknown field and a hidden character, holding nothing", async () => {
      for (const made of [await keyFor(web, { website: "read" }), await keyFor(ed)]) {
        expect((await call(made.secret, "change_named_page", { page_id: home, fields: { heroLead: "New" } })).isError).toBe(true);
      }
      const made = await keyFor(web);
      expect((await call(made.secret, "change_named_page", { page_id: about, fields: { heroLead: "New" } })).text).toContain("change_live_page");
      expect((await call(made.secret, "change_named_page", { page_id: home, fields: { body: "<p>x</p>" } })).text).toContain("no field called body");
      expect((await call(made.secret, "change_named_page", { page_id: home, fields: { heroLead: "Ne\u202Ew" } })).text).toContain("hidden character");
      expect((await call(made.secret, "change_named_page", { page_id: home, fields: { heroLead: "Renew at existenti\u0430lanalysis.org.uk/renew" } })).text).toContain("mixes alphabets");
      // And on a page of words, as change_live_page.
      expect((await call(made.secret, "change_live_page", { page_id: about, description: "Visit existenti\u0430lanalysis.org.uk" })).text).toContain("mixes alphabets");
      expect((await call(made.secret, "change_named_page", { page_id: home, fields: { heroHeading: "Welcome to the\nSociety" } })).text).toContain("different from what it says now");
      await db.update(schema.sitePages).set({ draft: words("Home", { heroLead: "Saved in Harbour" }) }).where(eq(schema.sitePages.id, home));
      expect((await call(made.secret, "change_named_page", { page_id: home, fields: { heroLead: "New" } })).text).toContain("not yet published");
    });
  });

});
