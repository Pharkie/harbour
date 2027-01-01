import * as OTPAuth from "otpauth";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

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

// PHASE 3A'S JOURNAL HOLD (services/agent-journal-changes.ts), through the
// real middleware as an agent reaches it: changing a journal article, or
// adding one. Refused where the role or the key lacks the Journal at Edit,
// held showing the owner each change and what goes to Crossref, run through
// the article screen's own services once allowed (its DOI queued for deposit
// as the screen's save queues it) and audited via the key, voided when a name
// on the card changed in between, and written by no dry run.
describe.skipIf(!hasDb)("MCP Journal holds (integration)", () => {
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
  let siobhanId: string;
  // "Mark" with a Cyrillic а: a name imitating another's.
  let lookalikeId: string;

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
    const [iss] = await db.insert(schema.journalIssues).values({ slug: "ea-36-2", volume: 36, number: 2 }).returning();
    await db.insert(schema.journalIssues).values({ slug: "ea-37-1", volume: 37, number: 1 });
    await db.insert(schema.journalSections).values([{ title: "Articles", position: 0 }, { title: "Book reviews", position: 1 }]);
    const [a] = await db.insert(schema.journalAuthors).values({ name: "Siobhan Card", sourceRef: "name:siobhan-card" }).returning();
    const [m] = await db.insert(schema.journalAuthors).values({ name: "Mаrk Smith", sourceRef: "name:mark-smith-x" }).returning();
    siobhanId = a!.id;
    lookalikeId = m!.id;
    const [art] = await db
      .insert(schema.journalArticles)
      .values({ title: "Being towards", slug: "being-towards", issueId: iss!.id, doi: "10.1/x1", doiStatus: "registered", access: "paywall", publishedAt: new Date("2025-07-01T00:00:00Z"), abstract: "On care." })
      .returning();
    articleId = art!.id;
    await db.insert(schema.articleAuthors).values({ articleId, authorId: siobhanId, position: 0 });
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
  const article = async () => (await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.id, articleId)))[0]!;
  const byline = async () =>
    (await db.select({ id: schema.articleAuthors.authorId, position: schema.articleAuthors.position }).from(schema.articleAuthors).where(eq(schema.articleAuthors.articleId, articleId))).sort((x, y) => x.position - y.position).map((r) => r.id);
  const carries = (facts: string | null, ...parts: string[]) => {
    for (const p of parts) expect(facts, p).toContain(p);
  };

  /** Refused before it runs, saying `why`. */
  async function refused(secret: string, args: Record<string, unknown>, why: string) {
    const r = await call(secret, "change_article", args);
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain(why);
  }

  it("keeps an undated draft out of a published article's related list, and off sale", async () => {
    const journal = await import("../../src/services/journal.js");
    const [iss] = await db.select().from(schema.journalIssues).where(eq(schema.journalIssues.volume, 36));
    const [draft] = await db.insert(schema.journalArticles).values({ title: "A draft", slug: "a-draft", issueId: iss!.id, access: "paywall" }).returning();
    await db.insert(schema.journalArticles).values({ title: "A neighbour", slug: "a-neighbour", issueId: iss!.id, publishedAt: new Date("2025-07-01T00:00:00Z") });
    const view = await journal.getArticleBySlug("being-towards");
    expect(view!.related.map((r) => r.slug)).toEqual(["a-neighbour"]);
    expect(await journal.purchaseArticle(null, draft!.id, { successUrl: "http://localhost/s", cancelUrl: "http://localhost/c" })).toMatchObject({ ok: false, reason: "not_found" });
  });

  it("🛑 corrects a published article's pages at once, depositing nothing, and Undo puts them back", async () => {
    await db.update(schema.journalArticles).set({ firstPage: 5, lastPage: 20 }).where(eq(schema.journalArticles.id, articleId));
    const { secret } = await keyFor(jed);
    const dry = await call(secret, "change_article", { article_id: articleId, last_page: 21, dry_run: true });
    expect(dry.json()).toMatchObject({ dry_run: true, written: false, changes: [{ field: "last_page", from: 20, to: 21 }] });
    expect(await article()).toMatchObject({ lastPage: 20, doiStatus: "registered" });

    const done = await call(secret, "change_article", { article_id: articleId, last_page: 21, request: "It ends on 21" });
    expect(done.isError, done.text).toBe(false);
    expect(done.json()).toMatchObject({ updated: true, fields: ["pages"], doi_deposit_queued: false });
    expect(await article()).toMatchObject({ firstPage: 5, lastPage: 21, doiStatus: "stale" });
    expect(deposits).toEqual([]);

    await refused(secret, { article_id: articleId, first_page: 30 }, "before the first");
    // With anything else, it is the article's save, which deposits: Harbour's alone.
    await refused(secret, { article_id: articleId, last_page: 22, title: "Being" }, "Harbour");
    expect(await article()).toMatchObject({ lastPage: 21, title: "Being towards" });

    const { undoAgentChange } = await import("../../src/services/agent-record.js");
    const [change] = await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.kind, "change"));
    await undoAgentChange(jed, change!.id);
    expect(await article()).toMatchObject({ firstPage: 5, lastPage: 20 });
    expect(deposits).toEqual([]);
  });

  it("🛑 corrects a reference's kind at once, depositing nothing, and Undo puts it back with its capitals", async () => {
    const raw = "Rowe, H. (1993). The Tides of Care. London: Quay.";
    const [cited] = await db.insert(schema.citations).values({ articleId, position: 0, rawText: raw, kind: "article", placed: true, source: "parser" }).returning();
    await db.insert(schema.citationFields).values({ citationId: cited!.id, field: "title", spanStart: 17, spanEnd: 34, value: "The Tides of Care", styled: "The tides of care", source: "parser" });
    const { secret } = await keyFor(jed);
    const read = async () => {
      const [c] = await db.select().from(schema.citations).where(eq(schema.citations.id, cited!.id));
      const [f] = await db.select().from(schema.citationFields).where(eq(schema.citationFields.citationId, cited!.id));
      return { kind: c!.kind, source: c!.source, styled: f!.styled };
    };
    const was = await read();
    expect((await call(secret, "journal_articles", { id: articleId })).json()).toMatchObject({ reference_count: 1 });
    const listed = (await call(secret, "journal_articles", { id: articleId, references: true })).json() as { references: { id: string; kind: string }[] };
    expect(listed.references).toMatchObject([{ id: cited!.id, kind: "article" }]);

    const ask = { article_id: articleId, reference_id: cited!.id, reference_kind: "book" };
    expect((await call(secret, "change_article", { ...ask, dry_run: true })).json()).toMatchObject({ written: false, changes: [{ field: "reference_kind", from: { untrusted_member_text: "article" }, to: { untrusted_member_text: "book" } }] });
    expect(await read()).toEqual(was);
    await refused(secret, { ...ask, title: "Being" }, "call of its own");
    await refused(secret, { ...ask, reference_id: articleId }, "No such reference");
    expect((await call(secret, "change_article", { ...ask, reference_kind: "novel", request: "x" })).isError).toBe(true);

    const done = await call(secret, "change_article", { ...ask, request: "It is a book" });
    expect(done.isError, done.text).toBe(false);
    expect(done.json()).toMatchObject({ updated: true, fields: ["reference_kind"], doi_deposit_queued: false });
    expect(done.text).toContain("still has the old reference");
    expect(await read()).toEqual({ kind: "book", source: "person", styled: null });
    expect(await article()).toMatchObject({ doiStatus: "stale" });

    const { undoAgentChange } = await import("../../src/services/agent-record.js");
    const [change] = await db.select().from(schema.agentChanges).where(eq(schema.agentChanges.kind, "change"));
    await undoAgentChange(jed, change!.id);
    expect(await read()).toEqual(was);
    expect(deposits).toEqual([]);
  });

  it("never sends Crossref an article with no published date, from the screen's save or an issue's publish", async () => {
    const doi = await import("../../src/services/doi.js");
    await db.update(schema.journalArticles).set({ publishedAt: null, doiStatus: "assigned" }).where(eq(schema.journalArticles.id, articleId));
    await doi.depositArticle(jed as never, articleId);
    await doi.depositArticle(jed as never, articleId, { mint: true });
    const [iss] = await db.select().from(schema.journalIssues).where(eq(schema.journalIssues.volume, 36));
    await doi.depositPublishedIssue(jed as never, iss!.id);
    expect(deposits).not.toContainEqual({ articleId });
    expect(await doi.submitDoi(jed as never, articleId)).toEqual({ ok: false, reason: "undated" });
    expect(await doi.countDoisNeedingDeposit(jed as never)).toMatchObject({ articles: 0 });
    // Dated, the same save queues it.
    await db.update(schema.journalArticles).set({ publishedAt: new Date("2025-07-01T00:00:00Z") }).where(eq(schema.journalArticles.id, articleId));
    await doi.depositArticle(jed as never, articleId);
    expect(deposits).toContainEqual({ articleId });
  });

  it("never sends Crossref an issue's own DOI while the issue has no published date", async () => {
    const doi = await import("../../src/services/doi.js");
    const [iss] = await db.update(schema.journalIssues).set({ doi: "10.1/i36.2", doiStatus: "assigned", publishedAt: null }).where(eq(schema.journalIssues.volume, 36)).returning();
    await doi.depositIssue(jed as never, iss!.id);
    expect(deposits).not.toContainEqual({ issueId: iss!.id });
    expect(await doi.submitIssueOwnDoi(jed as never, iss!.id)).toEqual({ ok: false, reason: "undated" });
    expect(await doi.countDoisNeedingDeposit(jed as never)).toMatchObject({ issues: 0 });
    // Dated, the same save queues it.
    await db.update(schema.journalIssues).set({ publishedAt: new Date("2025-07-01T00:00:00Z") }).where(eq(schema.journalIssues.id, iss!.id));
    await doi.depositIssue(jed as never, iss!.id);
    expect(deposits).toContainEqual({ issueId: iss!.id });
  });

  it("sells no issue that isn't on the site", async () => {
    const journal = await import("../../src/services/journal.js");
    const urls = { successUrl: "http://localhost/s", cancelUrl: "http://localhost/c" };
    const [undated] = await db.select().from(schema.journalIssues).where(eq(schema.journalIssues.volume, 37));
    const [scheduled] = await db.insert(schema.journalIssues).values({ slug: "ea-37-2", volume: 37, number: 2, publishedAt: new Date(Date.now() + 7 * 86_400_000) }).returning();
    for (const iss of [undated!, scheduled!]) expect(await journal.purchaseIssue(null, iss.id, urls)).toEqual({ ok: false, reason: "not_found" });
  });

  it("adds a new article off the site at once, in the issue named, minting no DOI, audited via the key with the request", async () => {
    const made = await keyFor(jed);
    const done = await call(made.secret, "change_article", { title: "On freedom", issue: { volume: 37, number: 1 }, authors: [{ author_id: siobhanId }], request: "Add the new review" });
    expect(done.isError, done.text).toBe(false);
    const id = String(done.json().id);
    const [made2] = await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.id, id));
    expect(made2).toMatchObject({ title: "On freedom", publishedAt: null, doi: null });
    expect(deposits).toHaveLength(0);
    const [audit] = await audits("journal.article_added");
    expect(audit!.actorLabel).toContain("via key Claude");
    expect(audit!.detail).toMatchObject({ keyRequest: "Add the new review" });
  });
});
