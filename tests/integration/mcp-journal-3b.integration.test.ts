import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Set before services load: storage.ts reads STORAGE_DIR once.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-mcp-journal-3b-"));

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// No DOI deposit leaves the building: each one queued is caught here, and
// Crossref is never called.
const deposits = vi.hoisted(() => [] as unknown[]);
vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return {
    ...actual,
    enqueueDoiDeposit: async (target: unknown) => {
      deposits.push(target);
    },
    enqueueScheduledEmail: async () => undefined,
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

// PHASE 3B'S JOURNAL HOLDS (services/agent-journal-articles.ts, -issues.ts,
// -authors.ts), through the real middleware as an agent reaches them: many
// articles changed or deleted at once, an issue's changes (held once live,
// always to delete), its calls for contributions, and an author merged or
// deleted. Each refused where the screen would refuse, held showing the owner
// what changes from Harbour's records, run through the screens' own services
// once allowed and audited via the key, voided when the card's facts changed
// in between, and written by no dry run. Crossref is never called.
describe.skipIf(!hasDb)("MCP Journal phase 3b holds (integration)", () => {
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
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  const jed = { id: "00000000-0000-0000-0000-0000000000d1", role: "journal_admin" as const, roles: ["journal_admin"] as const };
  type Staff = typeof boss | typeof ed | typeof jed;
  let articleId: string;
  let draftId: string;
  let issueId: string;
  let futureIssueId: string;
  let siobhanId: string;
  // "Mark" with a Cyrillic а: a name imitating another's.
  let lookalikeId: string;
  let viewId: string;
  let everyoneId: string;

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
    deposits.length = 0;
    await resetDb();
    const staff = [boss, boss2, ed, jed];
    await db.insert(schema.members).values(staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })));
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    const close = new Date(Date.now() + 200 * 86_400_000);
    const [iss] = await db.insert(schema.journalIssues).values({ slug: "ea-36-2", volume: 36, number: 2, doi: "10.1/i36.2", doiStatus: "registered", publishedAt: new Date("2025-07-01T00:00:00Z") }).returning();
    const [fut] = await db.insert(schema.journalIssues).values({ slug: "ea-37-1", volume: 37, number: 1, submissionsCloseAt: close }).returning();
    issueId = iss!.id;
    futureIssueId = fut!.id;
    await db.insert(schema.journalSections).values([{ title: "Articles", position: 0 }, { title: "Book reviews", position: 1 }]);
    const [a] = await db.insert(schema.journalAuthors).values({ name: "Siobhan Card", sourceRef: "name:siobhan-card", orcid: "0000-0001-0000-0001" }).returning();
    const [m] = await db.insert(schema.journalAuthors).values({ name: "Mаrk Smith", sourceRef: "name:mark-smith-x", affiliation: "NSPC" }).returning();
    siobhanId = a!.id;
    lookalikeId = m!.id;
    const [art] = await db
      .insert(schema.journalArticles)
      .values({ title: "Being towards", slug: "being-towards", issueId, doi: "10.1/x1", doiStatus: "registered", access: "paywall", publishedAt: new Date("2025-07-01T00:00:00Z"), bodyHtml: "<p>Text.</p>" })
      .returning();
    const [draft] = await db.insert(schema.journalArticles).values({ title: "A draft", slug: "a-draft", issueId, access: "paywall" }).returning();
    articleId = art!.id;
    draftId = draft!.id;
    await db.insert(schema.articleAuthors).values([{ articleId, authorId: siobhanId, position: 0 }, { articleId: draftId, authorId: lookalikeId, position: 0 }]);
    const [view] = await db.insert(schema.savedViews).values({ name: "Members", scope: "shared", filter: { categories: ["member"] }, position: 1 }).returning();
    const [all] = await db.insert(schema.savedViews).values({ name: "All of them", scope: "shared", filter: {}, position: 2 }).returning();
    viewId = view!.id;
    everyoneId = all!.id;
  });

  /** A key named "Claude", given everything the owner's role allows. */
  const keyFor = async (who: Staff) => {
    await keys.setAiAccess(who.id === boss.id ? boss2 : boss, who.id, true);
    const all = Object.fromEntries(
      KEY_CAPABILITIES.flatMap((c) => {
        const g = grantOf(who, c);
        const l = typeof g === "string" ? g : g.level;
        return l === "none" ? [] : [[c, l]];
      }),
    );
    return keys.createApiKey(who, { name: "Claude", code: await code(), grants: all });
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

  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
  const carries = (facts: string | null, ...parts: string[]) => {
    for (const p of parts) expect(facts, p).toContain(p);
  };

  /** Refused before it runs, saying `why`. */
  async function refused(secret: string, tool: string, args: Record<string, unknown>, why: string) {
    const r = await call(secret, tool, args);
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain(why);
  }

  const articleRow = async (id: string) => (await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.id, id)))[0];
  const issueRow = async (id: string) => (await db.select().from(schema.journalIssues).where(eq(schema.journalIssues.id, id)))[0];

  describe("bulk_update_articles", () => {
    it("counts each article it names toward the key's bulk limits", async () => {
      const { classifyKeyRequest } = await import("../../src/lib/api-key-limits.js");
      const c = classifyKeyRequest("POST", "/api/mcp/tools/bulk_update_articles", { article_ids: [articleId, draftId], access: "open", articles_live: true });
      expect(c).toMatchObject({ refused: false });
      expect(!c.refused && c.items).toEqual([articleId, draftId]);
    });
  });

  // The security read of #1410 (sec-3b-journal): each finding's repro.
  describe("the security read's repros", () => {
    const nextWeek = () => new Date(Date.now() + 7 * 86_400_000);
    const settingsWith = async (values: Record<string, unknown>) => {
      const [row] = await db.select({ id: schema.appSettings.id }).from(schema.appSettings).limit(1);
      if (row) await db.update(schema.appSettings).set(values).where(eq(schema.appSettings.id, row.id));
      else await db.insert(schema.appSettings).values(values as never);
    };

    it("refuses on the screen's own services a volume and number another issue has", async () => {
      const journal = await import("../../src/services/journal.js");
      await expect(journal.createIssue(jed, { volume: 36, number: 2, title: "" })).rejects.toThrow("There is an issue 36.2 already.");
      await expect(journal.updateIssue(jed, futureIssueId, { volume: 36, number: 2 })).rejects.toThrow("There is an issue 36.2 already.");
      expect((await journal.updateIssue(jed, futureIssueId, { number: 3 }))!.number).toBe(3);
    });

    it("counts only the published articles in the public issue list, as the issue page", async () => {
      await settingsWith({ journalArticlePricePennies: 500, journalIssuePricePennies: 1500 });
      const journal = await import("../../src/services/journal.js");
      const [listed] = (await journal.listIssues()).filter((i) => i.id === issueId);
      expect(listed!.articleCount).toBe(1);
      expect((await journal.getIssueWithToc("ea-36-2"))!.toc).toHaveLength(1);
    });

    it("deletes an issue's cover and PDF from storage with it", async () => {
      const storage = await import("../../src/services/storage.js");
      const journal = await import("../../src/services/journal.js");
      const cover = `test/sec-3b-${Date.now()}-cover.jpg`;
      const pdf = `test/sec-3b-${Date.now()}-issue.pdf`;
      await storage.putObject(cover, new Uint8Array([1]), "image/jpeg");
      await storage.putObject(pdf, new Uint8Array([2]), "application/pdf");
      await db.update(schema.journalIssues).set({ coverImageKey: cover, pdfFileKey: pdf }).where(eq(schema.journalIssues.id, futureIssueId));
      expect(await journal.deleteIssue(jed, futureIssueId)).toBe(true);
      expect(await storage.getObject(cover)).toBeNull();
      expect(await storage.getObject(pdf)).toBeNull();
    });
  });
});
