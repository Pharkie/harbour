import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as OTPAuth from "otpauth";
import { Jimp } from "jimp";
import { PDFDocument } from "pdf-lib";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// The stored bytes, in memory.
const stored = new Map<string, Uint8Array>();
// What the journal pipeline says about a build.
const pipeline: { status: { stages?: Record<string, unknown> }; toc: unknown } = { status: {}, toc: null };
const refusing = new Set<string>();
// Run inside an erasure, after it has deleted the files it knew of.
const mailchimpGap: { run?: () => Promise<void> } = {};
vi.mock("../../src/services/mailchimp-sync.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/mailchimp-sync.js")>()),
  deleteFromMailchimpForErasure: async () => {
    await mailchimpGap.run?.();
    return { byHand: [], check: [] };
  },
}));
vi.mock("../../src/services/storage.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/storage.js")>();
  return {
    ...actual,
    getObject: async (key: string) => stored.get(key) ?? null,
    streamObject: async (key: string) => (stored.has(key) ? { size: stored.get(key)!.byteLength, body: new Blob([stored.get(key)! as Uint8Array<ArrayBuffer>]).stream() } : null),
    listKeys: async (folder: string) => [...stored.keys()].filter((k) => k.startsWith(folder)),
    readObject: async (key: string) => (stored.has(key) ? { status: "ok" as const, bytes: stored.get(key)! } : { status: "absent" as const }),
    putObject: async (key: string, body: Uint8Array) => {
      stored.set(key, body);
      return true;
    },
    putObjectOnce: async (key: string, body: Uint8Array) => {
      stored.set(key, body);
      return "stored" as const;
    },
    // As storage answers: true for a key never there, false when it refuses.
    deleteObject: async (key: string) => (refusing.has(key) ? false : (stored.delete(key), true)),
  };
});

// The pipeline is another container: its client stands in, the build rows real.
const stages: string[] = [];
const builds = join(tmpdir(), `hbr-agent-uploads-${process.pid}`);
vi.mock("../../src/services/pipeline-client.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/pipeline-client.js")>()),
  isPipelineConfigured: () => true,
  buildWorkDir: (id: string) => join(builds, id),
  prepareBuild: async (id: string) => void (await mkdir(join(builds, id, "input"), { recursive: true })),
  writeToc: async () => {},
  buildStatus: async (id: string) => ({ build_id: id, ...pipeline.status }),
  readToc: async () => pipeline.toc,
  startStage: async (_id: string, stage: string) => void stages.push(stage),
}));

const hasDb = await testDbAvailable();

// THE SCREENS' OTHER UPLOADS AND THE WEBSITE ZIP, THROUGH A KEY (uploads are
// parity, 14 Dec): through the real middleware and MCP endpoint, as an agent
// reaches them.
describe.skipIf(!hasDb)("MCP photo, event, email and journal uploads, and the website zip (integration)", () => {
  type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let onRequest: Handler;
  let POST: (context: unknown) => Promise<Response>;
  let UPLOAD: (context: unknown) => Promise<Response>;
  let DOWNLOAD: (context: unknown) => Promise<Response>;

  const SECRET = "JBSWY3DPEHPK3PXP";
  const code = async () => {
    await db.update(schema.memberTwoFactor).set({ lastStepUp: null });
    return new OTPAuth.TOTP({ algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(SECRET) }).generate();
  };
  const boss = { id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" as const, roles: ["superadmin"] as const };
  const web = { id: "00000000-0000-0000-0000-0000000000f1", role: "website_editor" as const, roles: ["website_editor"] as const };
  const ed = { id: "00000000-0000-0000-0000-0000000000e1", role: "events_admin" as const, roles: ["events_admin"] as const };
  const deputy = { id: "00000000-0000-0000-0000-0000000000b2", role: "superadmin" as const, roles: ["superadmin"] as const };
  type Staff = typeof boss | typeof web | typeof ed;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    keys = await import("../../src/services/api-keys.js");
    onRequest = (await import("../../src/middleware.js")).onRequest as unknown as Handler;
    POST = (await import("../../src/pages/api/mcp.js")).POST as unknown as typeof POST;
    UPLOAD = (await import("../../src/pages/api/agent-upload/[token].js")).POST as unknown as typeof UPLOAD;
    DOWNLOAD = (await import("../../src/pages/api/agent-download/[token].js")).GET as unknown as typeof DOWNLOAD;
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

  /** The upload link, as an agent's shell sends to it: no session, no key. */
  async function send(uploadUrl: string, bytes: Uint8Array, type: string): Promise<Response> {
    const url = new URL(uploadUrl.replace(/^https?:\/\/[^/]+/, "http://localhost"));
    const request = new Request(url, { method: "POST", headers: { "content-type": type, "content-length": String(bytes.byteLength) }, body: new Blob([bytes as Uint8Array<ArrayBuffer>]) });
    const context = { request, url, cookies, locals: {}, params: { token: url.pathname.split("/").pop() } };
    return onRequest(context, () => UPLOAD(context));
  }

  const rows = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
  const made = async (tool: string) => db.select().from(schema.agentChanges).where(eq(schema.agentChanges.tool, tool));
  const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
  const NOWHERE = "00000000-0000-0000-0000-000000000099";
  let PNG: Uint8Array, PDF: Uint8Array, person: string, event: string, issue: string, campaign: string;

  beforeAll(async () => {
    PNG = new Uint8Array(await new Jimp({ width: 20, height: 20, color: 0x3366ccff }).getBuffer("image/png"));
    const doc = await PDFDocument.create();
    doc.addPage().drawText("An article about existential analysis");
    PDF = await doc.save();
  });

  beforeEach(async () => {
    await resetDb();
    stored.clear();
    refusing.clear();
    mailchimpGap.run = undefined;
    pipeline.status = {};
    pipeline.toc = null;
    stages.length = 0;
    const staff = [boss, web, ed, deputy];
    await db.insert(schema.members).values(staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })));
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    person = (await db.insert(schema.members).values({ email: "jo@example.com", firstName: "Jo", lastName: "Bell" }).returning({ id: schema.members.id }))[0]!.id;
    const { createEvent } = await import("../../src/services/events.js");
    event = (await createEvent(boss, { title: "Autumn conference" })).id;
    issue = (await db.insert(schema.journalIssues).values({ volume: 37, number: 2, slug: "37-2" }).returning({ id: schema.journalIssues.id }))[0]!.id;
    const { saveDraft } = await import("../../src/services/campaigns.js");
    campaign = (await saveDraft(boss, { subject: "News", blocks: [{ type: "text", text: "Hello" }], category: "newsletter" })).id;
  });

  /** A link for one upload, its bytes sent, and its upload_id. */
  async function sent(secret: string, args: Record<string, unknown>, bytes: Uint8Array, type: string): Promise<string> {
    const link = (await call(secret, "upload_link", args)).json();
    const res = await send(String(link.upload_url), bytes, type);
    expect(res.status).toBe(200);
    return String(link.upload_id);
  }

  it("🛑 replaces only an article's PDF, starts no build, and Undo puts the old one back", async () => {
    const pdfOf = async (pages: number) => {
      const doc = await PDFDocument.create();
      for (let i = 0; i < pages; i++) {
        const page = doc.addPage();
        for (let l = 0; l < 30; l++) page.drawText("Being is time, and time is what the hour is made of.", { x: 40, y: 780 - l * 20, size: 10 });
      }
      return doc.save();
    };
    const [OLD, NEW] = [await pdfOf(2), await pdfOf(3)];
    const [art] = await db.insert(schema.journalArticles).values({ title: "Being is time", slug: "being-is-time", issueId: issue, bodyHtml: "<p>Text.</p>", doi: "10.1/b", doiStatus: "registered", publishedAt: new Date("2025-01-01") }).returning();
    await (await import("../../src/services/galleys.js")).uploadGalley(boss, art!.id, "pdf", OLD, "generated");
    const key = `journal/${art!.id}/pdf.pdf`;
    const { secret } = await keyFor(boss);
    const upload_id = await sent(secret, { for: "article_pdf", record_id: art!.id }, NEW, "application/pdf");
    const args = { as: "article_pdf_only", article_id: art!.id, upload_id, file_name: "being.pdf", reason: "A page was missing" };
    expect((await call(secret, "upload_journal_pdf", { ...args, reason: undefined })).text).toContain("Give reason");
    expect((await call(secret, "upload_journal_pdf", { ...args, dry_run: true })).json()).toMatchObject({ written: false, would_replace: { pages: 3 } });
    expect(Buffer.from(stored.get(key)!).equals(Buffer.from(OLD))).toBe(true);

    const done = await call(secret, "upload_journal_pdf", args);
    expect(done.isError, done.text).toBe(false);
    expect(Buffer.from(stored.get(key)!).equals(Buffer.from(NEW))).toBe(true);
    expect(stages).toEqual([]);
    const [now] = await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.id, art!.id));
    expect(now).toMatchObject({ bodyHtml: "<p>Text.</p>", doiStatus: "registered" });

    const { undoAgentChange } = await import("../../src/services/agent-record.js");
    await undoAgentChange(boss, (await made("upload_journal_pdf"))[0]!.id);
    expect(Buffer.from(stored.get(key)!).equals(Buffer.from(OLD))).toBe(true);
  });

  it("refuses a link to a key that may not make the upload", async () => {
    const { secret } = await keyFor(web);
    for (const [what, record] of [["person_photo", person], ["speaker_photo", person], ["event_picture", event], ["email_image", campaign], ["new_article_pdf", issue], ["issue_pdf", undefined]] as const) {
      const out = await call(secret, "upload_link", { for: what, ...(record ? { record_id: record } : {}) });
      expect(out.isError, `${what}: ${out.text}`).toBe(true);
    }
    // And a superadmin's key narrowed to reading.
    const narrow = await keyFor(boss, { website: "read" });
    expect((await call(narrow.secret, "upload_link", { for: "person_photo", record_id: person })).isError).toBe(true);
  });

  it("binds a link to its kind, record and type, and takes it once", async () => {
    const { secret } = await keyFor(boss);
    const link = (await call(secret, "upload_link", { for: "person_photo", record_id: person })).json();
    expect((await send(String(link.upload_url), PDF, "application/pdf")).status).toBe(415);
    expect((await send(String(link.upload_url), new Uint8Array(5 * 1024 * 1024 + 1), "image/png")).status).toBe(413);
    expect((await send(String(link.upload_url), PNG, "image/png")).status).toBe(200);
    expect((await send(String(link.upload_url), PNG, "image/png")).status).toBe(409);
    const upload_id = String(link.upload_id);
    // Another kind, and another record.
    expect((await call(secret, "add_person_photo", { person_id: person, kind: "speaker", upload_id })).isError).toBe(true);
    expect((await call(secret, "add_person_photo", { person_id: web.id, kind: "profile", upload_id })).text).toContain("another upload");
    expect((await call(secret, "upload_file", { upload_id, file_name: "a.png" })).text).toContain("another upload");

    expect((await call(secret, "add_person_photo", { person_id: person, kind: "profile", upload_id, dry_run: true })).isError).toBe(false);
    expect(await rows("member.photo_added")).toHaveLength(0);
    const done = await call(secret, "add_person_photo", { person_id: person, kind: "profile", upload_id, request: "Add Jo's photo" });
    expect(done.isError, done.text).toBe(false);
    expect((await db.select().from(schema.members).where(eq(schema.members.id, person)))[0]!.avatarPath).toContain("avatar");
    expect(await rows("member.photo_added")).toHaveLength(1);
    expect((await made("add_person_photo"))[0]).toMatchObject({ subjectId: person, request: "Add Jo's photo" });
    // Used up, and never replaced.
    expect((await call(secret, "add_person_photo", { person_id: person, kind: "profile", upload_id })).isError).toBe(true);
    expect((await call(secret, "add_person_photo", { person_id: person, kind: "profile", content_base64: b64(PNG), content_type: "image/png" })).text).toContain("already have");
  });

  it("refuses an expired upload, the wrong type and too large a file inline", async () => {
    const { secret } = await keyFor(boss);
    const upload_id = await sent(secret, { for: "person_photo", record_id: person }, PNG, "image/png");
    await db.update(schema.agentLinks).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await call(secret, "add_person_photo", { person_id: person, kind: "profile", upload_id })).text).toContain("expired");
    const inline = (content_base64: string, content_type: string) => call(secret, "add_person_photo", { person_id: person, kind: "profile", content_base64, content_type });
    expect((await inline(b64(PDF), "application/pdf")).isError).toBe(true);
    expect((await inline(b64(PDF), "image/png")).isError).toBe(true);
    expect((await db.select().from(schema.members).where(eq(schema.members.id, person)))[0]!.avatarPath).toBeNull();
  });

  it("puts a picture and a file on an event, and audits a change to a published one", async () => {
    const { secret } = await keyFor(ed);
    const picture = await call(secret, "upload_event_file", { event_id: event, as: "picture", upload_id: await sent(secret, { for: "event_picture", record_id: event }, PNG, "image/png"), file_name: "hall.png", description: "The hall" });
    expect(picture.isError, picture.text).toBe(false);
    expect((await eventRow()).imageId).toBe(picture.json().file_id);
    expect(await rows("event.draft_changed")).not.toHaveLength(0);

    await db.update(schema.events).set({ published: true }).where(eq(schema.events.id, event));
    const file = await call(secret, "upload_event_file", { event_id: event, as: "file", content_base64: b64(PDF), content_type: "application/pdf", file_name: "Programme.pdf" });
    expect(file.isError, file.text).toBe(false);
    expect((await eventRow()).attachments.map((a) => a.name)).toEqual(["Programme.pdf"]);
    expect(await rows("event.changed")).toHaveLength(1);
    expect(await made("upload_event_file")).toHaveLength(2);

    const lying = await call(secret, "upload_event_file", { event_id: event, as: "file", content_base64: b64(PNG), content_type: "application/pdf", file_name: "x.pdf" });
    expect(lying.isError).toBe(true);
    expect((await call(secret, "upload_event_file", { event_id: event, as: "picture", file_id: NOWHERE })).isError).toBe(true);
    expect((await eventRow()).imageId).not.toBeNull();
    expect((await call((await keyFor(web)).secret, "upload_event_file", { event_id: event, as: "file", content_base64: b64(PDF), content_type: "application/pdf", file_name: "x.pdf" })).isError).toBe(true);
  });

  it("puts an image into a draft campaign", async () => {
    const { secret } = await keyFor(boss);
    const upload_id = await sent(secret, { for: "email_image", record_id: campaign }, PNG, "image/png");
    const done = await call(secret, "add_campaign_image", { campaign_id: campaign, upload_id, alt: "A blue square", after: 0 });
    expect(done.isError, done.text).toBe(false);
    const [row] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, campaign));
    expect(row!.blocks!.map((b) => b.type)).toEqual(["image", "text"]);
    expect(await rows("email.image_added")).toHaveLength(1);
    expect((await call(secret, "add_campaign_image", { campaign_id: campaign, upload_id, alt: "Again" })).isError).toBe(true);
    expect((await call((await keyFor(ed)).secret, "add_campaign_image", { campaign_id: campaign, content_base64: b64(PNG), content_type: "image/png", alt: "No" })).isError).toBe(true);
    await db.update(schema.emailCampaigns).set({ status: "sent" });
    expect((await call(secret, "add_campaign_image", { campaign_id: campaign, content_base64: b64(PNG), content_type: "image/png", alt: "No" })).isError).toBe(true);
  });

  it("starts the journal's builds from a PDF, and publishes nothing", async () => {
    const { secret } = await keyFor(boss);
    const upload_id = await sent(secret, { for: "issue_pdf" }, PDF, "application/pdf");
    const done = await call(secret, "upload_journal_pdf", { as: "issue", upload_id, file_name: "../../37-3.pdf" });
    expect(done.isError, done.text).toBe(false);
    expect(stages).toEqual(["derive"]);
    expect(await rows("journal.issue.build.start")).toHaveLength(1);
    expect(await made("upload_journal_pdf")).toHaveLength(1);
    expect((await db.select().from(schema.journalIssues))).toHaveLength(1);
    expect((await call(secret, "upload_journal_pdf", { as: "issue", upload_id, file_name: "a.pdf" })).isError).toBe(true);
    expect((await call(secret, "upload_journal_pdf", { as: "new_article", issue_id: issue, content_base64: b64(PNG), content_type: "image/png", file_name: "a.pdf" })).isError).toBe(true);
    expect((await call((await keyFor(web)).secret, "upload_journal_pdf", { as: "issue", content_base64: b64(PDF), content_type: "application/pdf", file_name: "a.pdf" })).isError).toBe(true);
    // One build at a time: with the issue's discarded, an article's starts.
    await db.update(schema.journalIssueBuilds).set({ status: "discarded" });
    const article = await call(secret, "upload_journal_pdf", { as: "new_article", issue_id: issue, content_base64: b64(PDF), content_type: "application/pdf", file_name: "Being.pdf" });
    expect(article.isError, article.text).toBe(false);
    expect(await db.select().from(schema.journalArticles)).toHaveLength(1);
  });

  it("reads a journal build for a person to publish, and refuses to publish it", async () => {
    const { secret } = await keyFor(boss);
    const started = await call(secret, "upload_journal_pdf", { as: "issue", content_base64: b64(PDF), content_type: "application/pdf", file_name: "37-3.pdf" });
    expect(started.isError, started.text).toBe(false);
    const read = await call(secret, "journal_build", {});
    expect(read.isError, read.text).toBe(false);
    expect(read.json()).toMatchObject({ plan: null });
    expect(read.text).toContain("/admin/journal/add-issue");

    for (const [args, page] of [[{}, "/admin/journal/add-issue"], [{ article_id: person }, `/admin/journal/${person}`]] as const) {
      const refused = await call(secret, "publish_journal_build", args);
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain("Crossref");
      expect(refused.text).toContain(page);
    }
    expect((await db.select().from(schema.journalIssueBuilds))[0]!.status).not.toBe("published");
    expect((await call((await keyFor(web)).secret, "journal_build", {})).isError).toBe(true);
  });

  const buildRows = async () => db.select().from(schema.journalIssueBuilds);
  const startArticle = async (secret: string) => {
    const out = await call(secret, "upload_journal_pdf", { as: "new_article", issue_id: issue, content_base64: b64(PDF), content_type: "application/pdf", file_name: "Being.pdf" });
    expect(out.isError, out.text).toBe(false);
    stages.length = 0;
    return (await db.select().from(schema.journalArticles))[0]!.id;
  };

  it("starts nothing when a journal build is read, and names the article's page", async () => {
    const { secret } = await keyFor(boss);
    const article = await startArticle(secret);
    const before = await buildRows();
    for (const args of [{ article_id: article }, {}]) {
      const read = await call(secret, "journal_build", args);
      expect(read.isError, read.text).toBe(false);
      expect(read.json()).toMatchObject({ ready: false });
      expect(read.text).toContain(`/admin/journal/${article}`);
      expect(read.text).not.toContain("add-issue");
    }
    expect(stages).toEqual([]);
    expect(await buildRows()).toEqual(before);
  });

  it("says nothing is in progress for a finished article build, even once retitled", async () => {
    const { secret } = await keyFor(boss);
    const article = await startArticle(secret);
    await db.update(schema.journalIssueBuilds).set({ status: "discarded" });
    await db.update(schema.journalArticles).set({ title: "Its real title" });
    const read = await call(secret, "journal_build", { article_id: article });
    expect(read.isError, read.text).toBe(true);
    expect(read.text).toContain("no build in progress");
    expect(stages).toEqual([]);
    expect((await buildRows())[0]!.status).toBe("discarded");

    await db.update(schema.journalIssueBuilds).set({ status: "failed", error: "Could not read /work/builds/x/input/Being.pdf" });
    const failed = await call(secret, "journal_build", { article_id: article });
    expect(failed.json()).toMatchObject({ ready: false, failed: true });
    expect(failed.text).toContain("Being.pdf");
    expect(failed.text).not.toContain("/work/");
    expect(stages).toEqual([]);
  });

  it("reads an issue build without recording it, with no container paths", async () => {
    const { secret } = await keyFor(boss);
    await call(secret, "upload_journal_pdf", { as: "issue", content_base64: b64(PDF), content_type: "application/pdf", file_name: "37-3.pdf" });
    stages.length = 0;
    const before = await buildRows();
    pipeline.status = { stages: { derive: { state: "ok", log: "read /work/builds/x/input/37-3.pdf, see https://example.com/a/b", finishedAt: new Date(Date.now() + 60_000).toISOString() } } };
    pipeline.toc = { volume: 37, date: "July 2026", source_pdf: "/work/builds/x/input/37-3.pdf", articles: [] };
    const read = await call(secret, "journal_build", {});
    expect(read.isError, read.text).toBe(false);
    expect(read.json()).toMatchObject({ build: { status: "awaiting_review" }, contents: { source_pdf: { untrusted_member_text: "37-3.pdf" }, date: { untrusted_member_text: "July 2026" } } });
    expect(read.text).not.toContain("/work/");
    expect(read.text).toContain("https://example.com/a/b");
    expect(stages).toEqual([]);
    expect(await buildRows()).toEqual(before);
  });

  const eventRow = async () => (await db.select().from(schema.events).where(eq(schema.events.id, event)))[0]!;
  const personRow = async () => (await db.select().from(schema.members).where(eq(schema.members.id, person)))[0]!;
  const blocks = async () => (await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, campaign)))[0]!.blocks!;
  const pdf = () => ({ event_id: event, as: "file", content_base64: b64(PDF), content_type: "application/pdf" });
  const png = () => ({ content_base64: b64(PNG), content_type: "image/png" });
  /** The record's Undo, pressed by the signed-in superadmin on each change of a tool, newest first. */
  const undo = async (tool: string) => {
    const { undoAgentChange } = await import("../../src/services/agent-record.js");
    const changes = (await made(tool)).filter((c) => !c.undoneAt).sort((a, b) => b.at.getTime() - a.at.getTime());
    return undoAgentChange(boss, changes[0]!.id);
  };

  it("keeps every file of two added at once, by agents or beside the screen", async () => {
    const { secret } = await keyFor(ed);
    // Two people's keys: one person's requests are taken one at a time.
    const other = (await keyFor(boss)).secret;
    const both = await Promise.all([secret, other].map((key, i) => call(key, "upload_event_file", { ...pdf(), file_name: ["one.pdf", "two.pdf"][i] })));
    expect(both.map((r) => r.isError), both.map((r) => r.text).join()).toEqual([false, false]);
    const { uploadEventAttachment } = await import("../../src/services/events-fields.js");
    const { updateEvent } = await import("../../src/services/events.js");
    const screen = await uploadEventAttachment(boss, event, PDF, "application/pdf", "screen.pdf");
    if (!screen.ok) throw new Error(screen.reason);
    await Promise.all([updateEvent(boss, event, { attachmentsAdd: [screen.attachment] }), call(secret, "upload_event_file", { ...pdf(), file_name: "three.pdf" })]);
    const files = (await eventRow()).attachments;
    expect(files.map((a) => a.name).sort()).toEqual(["one.pdf", "screen.pdf", "three.pdf", "two.pdf"]);
    for (const a of files) expect(stored.has(a.key), a.name).toBe(true);
    // The screen's remove takes off its own file only.
    await updateEvent(boss, event, { attachmentsRemove: [screen.attachment.key] });
    expect((await eventRow()).attachments).toHaveLength(3);
  });

  it("adds one of two photos sent at once, and takes one upload once", async () => {
    const { secret } = await keyFor(boss);
    const other = (await keyFor(deputy)).secret;
    const two = await Promise.all([secret, other].map((key) => call(key, "add_person_photo", { person_id: person, kind: "profile", ...png() })));
    expect(two.filter((r) => !r.isError), two.map((r) => r.text).join()).toHaveLength(1);
    expect(two.find((r) => r.isError)!.text).toContain("already have");

    // One upload belongs to one key, so two calls holding it meet in the service.
    const { createUploadLink, bytesOf } = await import("../../src/services/agent-links.js");
    const { key } = await keyFor(boss);
    const target = { uploadFor: "email_image" as const, recordId: campaign };
    const link = await createUploadLink(key.id, target);
    expect((await send(link.upload_url, PNG, "image/png")).status).toBe(200);
    const held = await Promise.all([0, 1].map(() => bytesOf(key.id, { upload_id: link.upload_id }, target)));
    let runs = 0;
    const spent = await Promise.allSettled(held.map((got) => got.spend(async () => void runs++)));
    expect(spent.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(runs).toBe(1);
  });

  it("keeps both of two images added at once, and leaves a scheduled email as it is", async () => {
    const { secret } = await keyFor(boss);
    const other = (await keyFor(deputy)).secret;
    const two = await Promise.all([secret, other].map((key, i) => call(key, "add_campaign_image", { campaign_id: campaign, alt: `image ${i}`, ...png() })));
    expect(two.map((r) => r.isError), two.map((r) => r.text).join()).toEqual([false, false]);
    expect(await blocks()).toHaveLength(3);
    const scheduledAt = new Date(Date.now() + 86_400_000);
    await db.update(schema.emailCampaigns).set({ scheduledAt, scheduledDigest: "as-approved" });
    expect((await call(secret, "add_campaign_image", { campaign_id: campaign, alt: "late", ...png() })).isError).toBe(true);
    const { changeDraftBlocks } = await import("../../src/services/campaigns.js");
    await expect(changeDraftBlocks(boss, campaign, () => [])).rejects.toThrow(/scheduled/);
    const [row] = await db.select().from(schema.emailCampaigns).where(eq(schema.emailCampaigns.id, campaign));
    expect(row).toMatchObject({ scheduledDigest: "as-approved" });
    expect(row!.blocks).toHaveLength(3);
  });

  it("refuses a link's use once its owner has lost the role", async () => {
    const { secret } = await keyFor(web);
    const download = String((await call(secret, "export_website", {})).json().download_url);
    const editor = await keyFor(boss);
    const upload_id = await sent(editor.secret, { for: "person_photo", record_id: person }, PNG, "image/png");
    await db.delete(schema.memberRoles);
    const url = new URL(download.replace(/^https?:\/\/[^/]+/, "http://localhost"));
    const context = { request: new Request(url), url, cookies, locals: {}, params: { token: url.pathname.split("/").pop() } };
    expect((await onRequest(context, () => DOWNLOAD(context))).status).toBeGreaterThanOrEqual(400);
    expect(await rows("export.website")).toHaveLength(0);
    const request = new Request("http://localhost/api/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${editor.secret}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "add_person_photo", arguments: { person_id: person, kind: "profile", upload_id } } }) });
    const mcp = { request, url: new URL(request.url), cookies, locals: {} };
    const res = await onRequest(mcp, () => POST(mcp));
    expect(await res.text()).not.toContain('\\"added\\"');
    expect((await personRow()).avatarPath).toBeNull();
  });

  it("adds a speaker photo, and Undo takes a photo off again", async () => {
    const { secret } = await keyFor(boss);
    await db.insert(schema.eventPeople).values({ eventId: event, memberId: person, role: "speaker" });
    const speaker = await call(secret, "add_person_photo", { person_id: person, kind: "speaker", ...png() });
    expect(speaker.isError, speaker.text).toBe(false);
    expect((await personRow()).speakerPhotoPath).toContain("speaker");
    expect((await call(secret, "add_person_photo", { person_id: person, kind: "profile", ...png() })).isError).toBe(false);
    await undo("add_person_photo");
    expect(await personRow()).toMatchObject({ avatarPath: null });
    await undo("add_person_photo");
    expect(await personRow()).toMatchObject({ speakerPhotoPath: null });
  });

  // A replaced or removed photo goes to the Files bin (services/photo-bin.ts).
  const bin = () => db.select().from(schema.siteFilesBin);
  const png2 = async () => new Uint8Array(await new Jimp({ width: 30, height: 10, color: 0xaa0000ff }).getBuffer("image/png"));
  const held = () => [...stored.entries()].filter(([k]) => k.startsWith(`members/${person}/`)).map(([k]) => k);
  const served = async (route: "photo" | "speaker-photo") => {
    const { GET } = route === "photo" ? await import("../../src/pages/api/members/[id]/photo.js") : await import("../../src/pages/api/members/[id]/speaker-photo.js");
    const url = new URL(`http://localhost/api/members/${person}/${route}`);
    // Asked as a superadmin, who sees any photo there is: 404 is nothing to serve.
    return (await GET({ params: { id: person }, locals: { actor: boss }, request: new Request(url), clientAddress: "203.0.113.9" } as never)).status;
  };

  it("replaces and removes a profile photo, keeping the old one for Undo and serving no removed one", async () => {
    const { secret } = await keyFor(boss);
    expect((await call(secret, "replace_person_photo", { person_id: person, kind: "profile", ...png() })).text).toContain("add_person_photo");
    expect((await call(secret, "remove_person_photo", { person_id: person, kind: "profile" })).isError).toBe(true);
    await call(secret, "add_person_photo", { person_id: person, kind: "profile", ...png() });
    const { avatarPath: path } = await personRow();
    const first = stored.get(path!)!;

    expect((await call(secret, "replace_person_photo", { person_id: person, kind: "profile", ...png(), dry_run: true })).isError).toBe(false);
    expect(await bin()).toHaveLength(0);
    const done = await call(secret, "replace_person_photo", { person_id: person, kind: "profile", content_base64: b64(await png2()), content_type: "image/png" });
    expect(done.isError, done.text).toBe(false);
    const [kept] = await bin();
    expect(kept!.storageKey).toMatch(new RegExp(`^members/${person}/bin/`));
    expect(stored.get(kept!.storageKey)).toEqual(first);
    expect(stored.get((await personRow()).avatarPath!)).not.toEqual(first);

    // The Files screen never lists, restores or deletes a person's photo.
    const files = await import("../../src/services/site-file-bin.js");
    expect(await files.listBin(boss)).toEqual([]);
    await expect(files.restoreFile(boss, kept!.id)).rejects.toThrow(/not in the bin/);
    await expect(files.purgeFile(boss, kept!.id)).rejects.toThrow(/not in the bin/);
    expect(await files.emptyBin(boss)).toEqual({ files: 0 });

    await undo("replace_person_photo");
    expect(stored.get((await personRow()).avatarPath!)).toEqual(first);

    const gone = await call(secret, "remove_person_photo", { person_id: person, kind: "profile" });
    expect(gone.isError, gone.text).toBe(false);
    expect((await personRow()).avatarPath).toBeNull();
    expect(stored.has(path!)).toBe(false);
    expect(await served("photo")).toBe(404);
    await undo("remove_person_photo");
    expect(stored.get((await personRow()).avatarPath!)).toEqual(first);
    expect(await served("photo")).toBe(200);
  });

  it("replaces and removes a speaker photo, and Undo brings its confirmed permission back", async () => {
    const { secret } = await keyFor(boss);
    await db.insert(schema.eventPeople).values({ eventId: event, memberId: person, role: "speaker" });
    await call(secret, "add_person_photo", { person_id: person, kind: "speaker", ...png() });
    const at = new Date("2026-12-01T10:00:00Z");
    await db.update(schema.members).set({ speakerPhotoPermissionBy: boss.id, speakerPhotoPermissionAt: at }).where(eq(schema.members.id, person));
    expect((await call(secret, "replace_person_photo", { person_id: person, kind: "speaker", ...png() })).isError).toBe(false);
    expect((await personRow()).speakerPhotoPermissionBy).toBeNull();
    await undo("replace_person_photo");
    expect(await personRow()).toMatchObject({ speakerPhotoPermissionBy: boss.id, speakerPhotoPermissionAt: at });
    expect((await call(secret, "remove_person_photo", { person_id: person, kind: "speaker" })).isError).toBe(false);
    expect(await served("speaker-photo")).toBe(404);
    await undo("remove_person_photo");
    expect(await personRow()).toMatchObject({ speakerPhotoPermissionBy: boss.id });
  });

  it("brings a speaker photo back unconfirmed when whoever confirmed it has been erased", async () => {
    const { secret } = await keyFor(boss);
    await db.insert(schema.eventPeople).values({ eventId: event, memberId: person, role: "speaker" });
    await call(secret, "add_person_photo", { person_id: person, kind: "speaker", ...png() });
    const [confirmer] = await db.insert(schema.members).values({ email: "confirmer@example.org", firstName: "Co", lastName: "Nfirmer" }).returning({ id: schema.members.id });
    await db.update(schema.members).set({ speakerPhotoPermissionBy: confirmer!.id, speakerPhotoPermissionAt: new Date() }).where(eq(schema.members.id, person));
    expect((await call(secret, "remove_person_photo", { person_id: person, kind: "speaker" })).isError).toBe(false);
    await db.delete(schema.members).where(eq(schema.members.id, confirmer!.id));
    await undo("remove_person_photo");
    expect(await personRow()).toMatchObject({ speakerPhotoPermissionBy: null, speakerPhotoPermissionAt: null });
  });

  it("refuses a key without the permission, and an Undo once another photo is there or the old one has gone", async () => {
    const boss1 = await keyFor(boss);
    await call(boss1.secret, "add_person_photo", { person_id: person, kind: "profile", ...png() });
    const narrow = await keyFor(web);
    expect((await call(narrow.secret, "remove_person_photo", { person_id: person, kind: "profile" })).isError).toBe(true);
    expect((await call(narrow.secret, "replace_person_photo", { person_id: person, kind: "profile", ...png() })).isError).toBe(true);
    expect((await personRow()).avatarPath).not.toBeNull();

    await call(boss1.secret, "remove_person_photo", { person_id: person, kind: "profile" });
    await call(boss1.secret, "add_person_photo", { person_id: person, kind: "profile", content_base64: b64(await png2()), content_type: "image/png" });
    await expect(undo("remove_person_photo")).rejects.toThrow(/changed since/);

    const { removeMemberPhoto } = await import("../../src/services/members.js");
    await removeMemberPhoto(boss, person);
    await db.delete(schema.siteFilesBin);
    await expect(undo("remove_person_photo")).rejects.toThrow(/no longer in the bin/);
  });

  it("empties a photo from the bin after 30 days, and erases the binned photos of a merged record at once", async () => {
    const { uploadMemberPhoto, removeMemberPhoto } = await import("../../src/services/members.js");
    await uploadMemberPhoto(boss, person, PNG, "image/png");
    await removeMemberPhoto(boss, person);
    const { purgeExpiredBin } = await import("../../src/services/site-file-bin.js");
    expect(await purgeExpiredBin()).toBe(0);
    await db.update(schema.siteFilesBin).set({ deletedAt: new Date(Date.now() - 31 * 86_400_000) });
    const [old] = await bin();
    refusing.add(old!.storageKey);
    expect(await purgeExpiredBin()).toBe(0);
    expect(await bin()).toHaveLength(1);
    refusing.clear();
    expect(await purgeExpiredBin()).toBe(1);
    expect(held()).toEqual([]);

    // Binned on a record later merged away: the survivor's erasure takes it.
    await uploadMemberPhoto(boss, person, PNG, "image/png");
    await removeMemberPhoto(boss, person);
    const [keep] = await db.insert(schema.members).values({ email: "jo2@example.com", firstName: "Jo", lastName: "Bell" }).returning({ id: schema.members.id });
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    await mergeMembers(boss, keep!.id, person);
    expect(await bin()).toHaveLength(1);
    const { eraseMember } = await import("../../src/services/member-erase.js");
    expect(await eraseMember(boss, keep!.id, "Jo Bell")).toMatchObject({ ok: true });
    expect(await bin()).toEqual([]);
    expect(held()).toEqual([]);
  });

  it("undoes nothing once the photo has changed since, though it looks the same as the change left it", async () => {
    const { secret } = await keyFor(boss);
    const other = (await keyFor(deputy)).secret;
    const { uploadMemberPhoto, removeMemberPhoto } = await import("../../src/services/members.js");
    await call(secret, "add_person_photo", { person_id: person, kind: "profile", ...png() });
    await call(secret, "replace_person_photo", { person_id: person, kind: "profile", ...png() });
    await call(other, "replace_person_photo", { person_id: person, kind: "profile", content_base64: b64(await png2()), content_type: "image/png" });
    const second = stored.get((await personRow()).avatarPath!);
    const [first] = (await made("replace_person_photo")).sort((a, b) => a.at.getTime() - b.at.getTime());
    const { undoAgentChange } = await import("../../src/services/agent-record.js");
    await expect(undoAgentChange(boss, first!.id)).rejects.toThrow(/changed since/);
    await expect(undo("add_person_photo")).rejects.toThrow(/changed since/);
    expect(stored.get((await personRow()).avatarPath!)).toEqual(second);

    // Removed by the agent; another added and removed since: none either way.
    await call(secret, "remove_person_photo", { person_id: person, kind: "profile" });
    await uploadMemberPhoto(boss, person, PNG, "image/png");
    await removeMemberPhoto(boss, person);
    await expect(undo("remove_person_photo")).rejects.toThrow(/changed since/);
    expect((await personRow()).avatarPath).toBeNull();
  });

  it("changes nothing, and strands no copy, when the database write fails", async () => {
    const { uploadMemberPhoto, removeMemberPhoto } = await import("../../src/services/members.js");
    await uploadMemberPhoto(boss, person, PNG, "image/png");
    const before = held();
    const first = stored.get(before[0]!);
    await db.execute(sql`create or replace function photo_bin_test_fail() returns trigger language plpgsql as 'begin raise exception ''no bin today''; end'`);
    await db.execute(sql`create trigger photo_bin_test_fail before insert on site_files_bin for each row execute function photo_bin_test_fail()`);
    try {
      await expect(uploadMemberPhoto(boss, person, await png2(), "image/png")).rejects.toThrow();
      await expect(removeMemberPhoto(boss, person)).rejects.toThrow();
    } finally {
      await db.execute(sql`drop function photo_bin_test_fail cascade`);
    }
    expect(held()).toEqual(before);
    expect(stored.get((await personRow()).avatarPath!)).toEqual(first);
    expect(await bin()).toEqual([]);
  });

  it("sweeps the folder after erasing: a file no row names, and a change made while it ran", async () => {
    const { uploadMemberPhoto, removeMemberPhoto } = await import("../../src/services/members.js");
    stored.set(`members/${person}/bin/stranded.png`, PNG);
    // A change landing after the erasure has read what to delete.
    mailchimpGap.run = async () => {
      await uploadMemberPhoto(boss, person, PNG, "image/png");
      await removeMemberPhoto(boss, person);
      await uploadMemberPhoto(boss, person, PNG, "image/png");
    };
    const { eraseMember } = await import("../../src/services/member-erase.js");
    expect(await eraseMember(boss, person, "Jo Bell")).toMatchObject({ ok: true });
    expect(await bin()).toEqual([]);
    expect(held()).toEqual([]);
  });

  it("names the photos still in the bin in the person's data export", async () => {
    const { uploadMemberPhoto, removeMemberPhoto } = await import("../../src/services/members.js");
    await uploadMemberPhoto(boss, person, PNG, "image/png");
    await removeMemberPhoto(boss, person);
    const { memberRecord } = await import("../../src/services/member-export.js");
    const text = JSON.stringify(await memberRecord(person));
    expect(text).toContain((await bin())[0]!.storageKey);
  });

  it("undoes an event's file and picture, naming the picture replaced", async () => {
    const { secret } = await keyFor(boss);
    const hall = await call(secret, "upload_event_file", { event_id: event, as: "picture", file_name: "hall.png", description: "The hall", ...png() });
    expect(hall.isError, hall.text).toBe(false);
    const other = new Uint8Array(await new Jimp({ width: 30, height: 10, color: 0xaa0000ff }).getBuffer("image/png"));
    const garden = await call(secret, "upload_event_file", { event_id: event, as: "picture", file_name: "garden.png", content_base64: b64(other), content_type: "image/png" });
    expect(garden.text).toContain("replaced_picture");
    // A draft's replaced picture is filed as a draft's change, never as one on the site.
    expect((await rows("event.draft_changed")).map((r) => (r.detail as Record<string, unknown>).replacedPicture)).toContain("hall");
    expect(await rows("event.changed")).toHaveLength(0);
    await undo("upload_event_file");
    expect((await eventRow()).imageId).toBe(hall.json().file_id);
    // The one taken off stays in the library.
    expect(await db.select().from(schema.siteFiles).where(eq(schema.siteFiles.id, String(garden.json().file_id)))).toHaveLength(1);
    await undo("upload_event_file");
    expect((await eventRow()).imageId).toBeNull();

    expect((await call(secret, "upload_event_file", { ...pdf(), file_name: "Programme.pdf" })).isError).toBe(false);
    await undo("upload_event_file");
    expect((await eventRow()).attachments).toEqual([]);

    await db.update(schema.events).set({ cancelledAt: new Date() }).where(eq(schema.events.id, event));
    expect((await call(secret, "upload_event_file", { ...pdf(), file_name: "late.pdf" })).text).toContain("cancelled");
  });

  it("refuses to undo to a picture since deleted, and leaves the event's picture", async () => {
    const { secret } = await keyFor(boss);
    const hall = await call(secret, "upload_event_file", { event_id: event, as: "picture", file_name: "hall.png", ...png() });
    const other = new Uint8Array(await new Jimp({ width: 30, height: 10, color: 0xaa0000ff }).getBuffer("image/png"));
    const garden = await call(secret, "upload_event_file", { event_id: event, as: "picture", file_name: "garden.png", content_base64: b64(other), content_type: "image/png" });
    await db.delete(schema.siteFiles).where(eq(schema.siteFiles.id, String(hall.json().file_id)));
    await expect(undo("upload_event_file")).rejects.toThrow(/deleted since/);
    expect((await eventRow()).imageId).toBe(garden.json().file_id);
  });

  it("prunes an upload's bytes even when a save took them and never finished", async () => {
    const { secret } = await keyFor(boss);
    const upload_id = await sent(secret, { for: "person_photo", record_id: person }, PNG, "image/png");
    // As a restart mid-save leaves it: claimed, the key off the row.
    await db.update(schema.agentLinks).set({ storageKey: null, expiresAt: new Date(Date.now() - 1000) });
    expect(stored.has(`agent-uploads/${upload_id}`)).toBe(true);
    const { pruneAgentLinks } = await import("../../src/services/agent-links.js");
    await pruneAgentLinks();
    expect(stored.has(`agent-uploads/${upload_id}`)).toBe(false);
  });

  it("keeps an expired upload for the next night when storage refuses the delete", async () => {
    const { secret } = await keyFor(boss);
    const upload_id = await sent(secret, { for: "person_photo", record_id: person }, PNG, "image/png");
    await db.update(schema.agentLinks).set({ expiresAt: new Date(Date.now() - 1000) });
    const { pruneAgentLinks } = await import("../../src/services/agent-links.js");
    const left = async () => (await db.select({ id: schema.agentLinks.id }).from(schema.agentLinks)).map((l) => l.id);
    refusing.add(`agent-uploads/${upload_id}`);
    await pruneAgentLinks();
    expect(await left()).toContain(upload_id);
    refusing.clear();
    await pruneAgentLinks();
    expect(await left()).not.toContain(upload_id);
    expect(stored.has(`agent-uploads/${upload_id}`)).toBe(false);
  });

  it("undoes an image in a draft", async () => {
    const { secret } = await keyFor(boss);
    expect((await call(secret, "add_campaign_image", { campaign_id: campaign, alt: "a", ...png() })).isError).toBe(false);
    await undo("add_campaign_image");
    expect((await blocks()).map((b) => b.type)).toEqual(["text"]);
  });

  it("edits, moves and removes a draft's parts, each undone from the record", async () => {
    const { secret } = await keyFor(boss);
    const { saveDraft } = await import("../../src/services/campaigns.js");
    const start = [
      { type: "heading" as const, text: "Autumn" },
      { type: "image" as const, url: "https://example.com/hall.png", alt: "The hall" },
      { type: "text" as const, text: "Hello" },
      { type: "button" as const, label: "Book", url: "https://example.com/book" },
    ];
    await saveDraft(boss, { id: campaign, subject: "News", blocks: start, category: "newsletter" });
    const listed = async () => ((await call(secret, "get_campaign", { campaign_id: campaign })).json().blocks as { position: number; block_ref: string; block_type: string }[]);
    const change = async (position: number, args: Record<string, unknown>) => call(secret, "change_campaign_block", { campaign_id: campaign, position, block_ref: (await listed())[position]!.block_ref, ...args });

    // A draft with an image is reworded part by part.
    expect((await call(secret, "update_campaign_draft", { campaign_id: campaign, body: "New words" })).text).toContain("change_campaign_block");
    const stale = (await listed())[2]!.block_ref;
    expect((await change(2, { action: "edit", text: "Good evening" })).isError).toBe(false);
    expect((await call(secret, "change_campaign_block", { campaign_id: campaign, position: 2, block_ref: stale, action: "remove" })).text).toContain("changed since");
    expect((await change(3, { action: "edit", url: "javascript:alert(1)" })).isError).toBe(true);
    expect((await change(1, { action: "edit", text: "No" })).isError).toBe(true);
    expect((await change(1, { action: "move", to: 0 })).isError).toBe(false);
    expect((await change(3, { action: "remove", dry_run: true })).isError).toBe(false);
    expect((await change(3, { action: "remove" })).isError).toBe(false);
    expect((await blocks()).map((b) => b.type)).toEqual(["image", "heading", "text"]);
    expect(await rows("campaign.draft_changed")).toHaveLength(3);

    await undo("change_campaign_block");
    await undo("change_campaign_block");
    await undo("change_campaign_block");
    expect(await blocks()).toEqual(start);

    expect((await call((await keyFor(ed)).secret, "change_campaign_block", { campaign_id: campaign, position: 0, block_ref: "x", action: "remove" })).isError).toBe(true);
    const held = (await listed())[0]!.block_ref;
    await db.update(schema.emailCampaigns).set({ scheduledAt: new Date(Date.now() + 86_400_000), scheduledDigest: "as-approved" });
    expect((await call(secret, "change_campaign_block", { campaign_id: campaign, position: 0, block_ref: held, action: "remove" })).text).toContain("scheduled");
    expect(await blocks()).toHaveLength(4);
  });

  it("previews a page as a member sees it only when asked, by a short link", async () => {
    const { secret } = await keyFor(web);
    const content = { title: "Archive", heading: "Archive", description: "", body: "<p>Back issues</p>" };
    const [page] = await db.insert(schema.sitePages).values({ slug: "archive-test", draft: content }).returning({ id: schema.sitePages.id });
    const { previewPage, PREVIEW_LINK_MINUTES } = await import("../../src/services/agent-links.js");
    const open = async (args: Record<string, unknown>) => {
      const out = (await call(secret, "page_preview", { page_id: page!.id, ...args })).json();
      expect(new Date(String(out.expires_at)).getTime()).toBeLessThanOrEqual(Date.now() + PREVIEW_LINK_MINUTES * 60_000);
      return previewPage(String(out.preview_url).split("/").pop()!);
    };
    expect(await open({})).toMatchObject({ asMember: false });
    expect(await open({ as: "member" })).toMatchObject({ asMember: true });
  });

  it("gives the website as a zip by a single-use link, audited", async () => {
    const { secret } = await keyFor(web);
    const fetchIt = (address: string) => {
      const url = new URL(address.replace(/^https?:\/\/[^/]+/, "http://localhost"));
      const context = { request: new Request(url), url, cookies, locals: {}, params: { token: url.pathname.split("/").pop() } };
      return onRequest(context, () => DOWNLOAD(context));
    };
    const first = String((await call(secret, "export_website", {})).json().download_url);
    const res = await fetchIt(first);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(await rows("export.website")).toHaveLength(1);
    expect((await fetchIt(first)).status).toBe(404);

    const late = String((await call(secret, "export_website", {})).json().download_url);
    await db.update(schema.agentLinks).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await fetchIt(late)).status).toBe(404);
    // A revoked key's link is dead.
    const { secret: other, key } = await keyFor(web);
    const revoked = String((await call(other, "export_website", {})).json().download_url);
    await db.update(schema.apiKeys).set({ revokedAt: new Date() }).where(eq(schema.apiKeys.id, key.id));
    expect((await fetchIt(revoked)).status).toBe(404);
    expect((await call((await keyFor(ed)).secret, "export_website", {})).isError).toBe(true);
  });
});
