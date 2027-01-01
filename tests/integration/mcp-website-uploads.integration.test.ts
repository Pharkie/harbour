import * as OTPAuth from "otpauth";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { KEY_CAPABILITIES } from "../../src/lib/api-key-grants.js";
import { grantOf } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

vi.mock("astro:middleware", () => ({ defineMiddleware: (fn: unknown) => fn }));

// The stored bytes, in memory.
const stored = new Map<string, Uint8Array>();
vi.mock("../../src/services/storage.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/storage.js")>();
  return {
    ...actual,
    getObject: async (key: string) => stored.get(key) ?? null,
    streamObject: async (key: string) => (stored.has(key) ? { size: stored.get(key)!.byteLength, body: new Blob([stored.get(key)! as Uint8Array<ArrayBuffer>]).stream() } : null),
    readObject: async (key: string) => (stored.has(key) ? { status: "ok" as const, bytes: stored.get(key)! } : { status: "absent" as const }),
    putObject: async (key: string, body: Uint8Array) => {
      stored.set(key, body);
      return true;
    },
    deleteObject: async (key: string) => stored.delete(key),
  };
});

const hasDb = await testDbAvailable();

// 14 DEC 2026: WHAT THE FILES SCREEN DOES, A KEY DOES. A file added
// (inline, or by an upload link its bytes are sent to), new bytes for one, a
// file deleted into the bin and restored from it, and a page looked at by a
// read-only preview link. Through the real middleware and MCP endpoint, as an
// agent reaches them; the bin's own rules through its service.
describe.skipIf(!hasDb)("MCP website uploads, the bin and previews (integration)", () => {
  type Handler = (context: unknown, next: () => Promise<Response>) => Promise<Response>;
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let keys: typeof import("../../src/services/api-keys.js");
  let onRequest: Handler;
  let POST: (context: unknown) => Promise<Response>;
  let UPLOAD: (context: unknown) => Promise<Response>;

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
    UPLOAD = (await import("../../src/pages/api/agent-upload/[token].js")).POST as unknown as typeof UPLOAD;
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

  const fileRow = async (id: string) => (await db.select().from(schema.siteFiles).where(eq(schema.siteFiles.id, id)))[0];
  const binRow = async (id: string) => (await db.select().from(schema.siteFilesBin).where(eq(schema.siteFilesBin.id, id)))[0];
  const audits = async (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
  const changes = async (tool: string) => db.select().from(schema.agentChanges).where(eq(schema.agentChanges.tool, tool));
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
  let folder: string, paper: string, page: string;

  beforeEach(async () => {
    await resetDb();
    const staff = [boss, web, ed];
    await db.insert(schema.members).values(staff.map((s, i) => ({ id: s.id, email: `staff${i}@example.com`, firstName: "Staff", lastName: s.role })));
    await db.insert(schema.memberRoles).values(staff.map((s) => ({ memberId: s.id, role: s.role })));
    await db.insert(schema.memberTwoFactor).values(staff.map((w) => ({ memberId: w.id, secret: SECRET, confirmedAt: new Date() })));
    [folder] = (await db.insert(schema.siteFolders).values({ name: "Accounts" }).returning()).map((f) => f.id) as [string];
    [paper] = (
      await db.insert(schema.siteFiles).values({ title: "Paper one", folderId: folder, storageKey: "paper-one", filename: "paper-one.pdf", contentType: "application/pdf", sizeBytes: 10, contentHash: "h1" }).returning()
    ).map((f) => f.id) as [string];
    const words = (heading: string) => ({ title: heading, heading, description: "", body: `<p>${heading} words</p>` });
    [page] = (await db.insert(schema.sitePages).values({ slug: "about/bursary", draft: words("Bursary draft"), published: words("Bursary live"), publishedAt: new Date() }).returning()).map((p) => p.id) as [string];
    stored.clear();
    stored.set("paper-one", new TextEncoder().encode("pdf"));
  });

  it("deletes a file into the bin, restores it with the same id, and Undo restores it too", async () => {
    const { secret } = await keyFor(web);
    const del = await call(secret, "delete_file", { file_id: paper, request: "bin the old paper" });
    expect(del.isError, del.text).toBe(false);
    expect(del.json()).toMatchObject({ deleted: true, in_bin: true });
    expect(await fileRow(paper)).toBeUndefined();
    expect((await binRow(paper))!.title).toBe("Paper one");
    // The bytes stay while it is in the bin.
    expect(stored.has("paper-one")).toBe(true);

    const listed = await call(secret, "website_files", { bin: true });
    expect(listed.json().total).toBe(1);
    expect(listed.text).toContain("Accounts");

    const back = await call(secret, "organise_files", { act: "restore_file", file_id: paper });
    expect(back.isError, back.text).toBe(false);
    expect((await fileRow(paper))!.folderId).toBe(folder);
    expect(await binRow(paper)).toBeUndefined();
    expect(await audits("website.file_restored")).toHaveLength(1);

    // Deleted again, then put back from "By an agent" with Undo.
    await call(secret, "delete_file", { file_id: paper });
    const rows = await changes("delete_file");
    expect(rows).toHaveLength(2);
    const { undoAgentChange } = await import("../../src/services/agent-record.js");
    const last = rows.sort((a, b) => b.at.getTime() - a.at.getTime())[0]!;
    await undoAgentChange(web as never, last.id);
    expect(await fileRow(paper)).toBeDefined();
  });

  it("keeps a file on a page out of the bin, and refuses a role with no Website", async () => {
    await db.update(schema.sitePages).set({ draft: { title: "B", heading: "B", description: "", body: `<p><a href="/api/website/document/${paper}">x</a></p>` } }).where(eq(schema.sitePages.id, page));
    const { secret } = await keyFor(web);
    const res = await call(secret, "delete_file", { file_id: paper });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("/about/bursary");
    expect(await fileRow(paper)).toBeDefined();

    const other = await keyFor(ed);
    for (const [name, args] of [
      ["upload_link", {}],
      ["upload_file", { file_name: "a.csv", content_base64: b64("a,b\n"), content_type: "text/csv" }],
    ] as const) {
      const r = await call(other.secret, name, args);
      expect(r.isError, name).toBe(true);
    }
    expect(await db.select().from(schema.agentLinks)).toHaveLength(0);
  });

  it("empties, purges and ages the bin: the bytes go, a restore of a file added again is refused", async () => {
    const bin = await import("../../src/services/site-file-bin.js");
    const media = await import("../../src/services/site-media.js");
    await media.deleteFile(web as never, paper);
    // The same file added again since: one library holds a file once.
    await db.insert(schema.siteFiles).values({ title: "Paper again", storageKey: "again", filename: "again.pdf", contentType: "application/pdf", sizeBytes: 10, contentHash: "h1" });
    await expect(bin.restoreFile(web as never, paper)).rejects.toThrow(/in the library again, as "Paper again"/);
    // Website at Edit only.
    await expect(bin.listBin(ed as never)).rejects.toThrow();
    await expect(bin.purgeFile(ed as never, paper)).rejects.toThrow();

    expect(await bin.purgeExpiredBin()).toBe(0);
    await db.update(schema.siteFilesBin).set({ deletedAt: sql`now() - interval '31 days'` });
    expect(await bin.purgeExpiredBin()).toBe(1);
    expect(await binRow(paper)).toBeUndefined();
    expect(stored.has("paper-one")).toBe(false);
  });

  it("adds a small file inline, with the screen's checks, recorded with Undo", async () => {
    const { secret } = await keyFor(web);
    const dry = await call(secret, "upload_file", { file_name: "accounts.pdf", content_base64: Buffer.from(PDF).toString("base64"), content_type: "application/pdf", dry_run: true });
    expect(dry.isError, dry.text).toBe(false);
    expect(await db.select().from(schema.siteFiles)).toHaveLength(1);

    const res = await call(secret, "upload_file", { file_name: "accounts.pdf", name: "Accounts 2025", into: folder, year: 2025, content_base64: Buffer.from(PDF).toString("base64"), content_type: "application/pdf", request: "add Ben's accounts" });
    expect(res.isError, res.text).toBe(false);
    const id = res.json().id as string;
    const row = await fileRow(id);
    expect(row).toMatchObject({ title: "Accounts 2025", folderId: folder, year: 2025, contentType: "application/pdf", uploadedBy: web.id });
    expect(JSON.stringify(res.json().address)).toContain(`/api/website/document/${id}`);
    expect(await audits("website.file_uploaded")).toHaveLength(1);

    // The same file twice is refused, as on the screen; so is a PDF that is not one.
    const twice = await call(secret, "upload_file", { file_name: "again.pdf", content_base64: Buffer.from(PDF).toString("base64"), content_type: "application/pdf" });
    expect(twice.isError).toBe(true);
    expect(twice.text).toContain("already in the library");
    const fake = await call(secret, "upload_file", { file_name: "fake.pdf", content_base64: b64("not a pdf"), content_type: "application/pdf" });
    expect(fake.isError).toBe(true);
    expect(fake.text).toContain("don't match");

    // Undo sends it to the bin.
    const [made] = await changes("upload_file");
    const { undoAgentChange } = await import("../../src/services/agent-record.js");
    await undoAgentChange(web as never, made!.id);
    expect(await fileRow(id)).toBeUndefined();
    expect(await binRow(id)).toBeDefined();
  });

  it("takes a file's bytes by an upload link, once, for the key that asked, and replaces a file in place", async () => {
    const { secret } = await keyFor(web);
    const link = (await call(secret, "upload_link", {})).json() as { upload_id: string; upload_url: string };
    expect(link.upload_url).toMatch(/\/api\/agent-upload\/[A-Za-z0-9_-]{43}$/);

    // Nothing sent yet.
    const early = await call(secret, "upload_file", { upload_id: link.upload_id, file_name: "a.pdf" });
    expect(early.isError).toBe(true);

    // A type the library does not take, then the real thing, then a second send.
    expect((await send(link.upload_url, PDF, "application/zip")).status).toBe(415);
    const sent = await send(link.upload_url, PDF, "application/pdf");
    expect(sent.status, await sent.clone().text()).toBe(200);
    expect((await send(link.upload_url, PDF, "application/pdf")).status).toBe(409);
    expect((await send(link.upload_url.replace(/.{4}$/, "AAAA"), PDF, "application/pdf")).status).toBe(404);

    // Another key cannot take it.
    const boss2 = await keyFor(boss);
    const stolen = await call(boss2.secret, "upload_file", { upload_id: link.upload_id, file_name: "a.pdf" });
    expect(stolen.isError).toBe(true);

    // New bytes for an existing file: its id, name and folder stay.
    const res = await call(secret, "upload_file", { upload_id: link.upload_id, file_name: "paper-v2.pdf", replace_file_id: paper });
    expect(res.isError, res.text).toBe(false);
    const row = await fileRow(paper);
    expect(row).toMatchObject({ title: "Paper one", folderId: folder, originalFilename: "paper-v2.pdf", sizeBytes: PDF.byteLength });
    // The waiting bytes and the link are gone.
    expect(await db.select().from(schema.agentLinks)).toHaveLength(0);
    expect([...stored.keys()].some((k) => k.startsWith("agent-uploads/"))).toBe(false);
  });

  it("gives a read-only preview link to a page's draft or live version, dead with its key", async () => {
    const made = await keyFor(web);
    const draft = await call(made.secret, "page_preview", { page_id: page });
    expect(draft.isError, draft.text).toBe(false);
    const url = draft.json().preview_url as string;
    expect(url).toMatch(/\/agent-preview\/[A-Za-z0-9_-]{43}$/);
    const { previewPage } = await import("../../src/services/agent-links.js");
    const token = url.split("/").pop()!;
    expect((await previewPage(token))!.page.heading).toBe("Bursary draft");
    const live = (await call(made.secret, "page_preview", { page_id: page, version: "live" })).json().preview_url as string;
    expect((await previewPage(live.split("/").pop()!))!.page.heading).toBe("Bursary live");
    // Nothing recorded as a change: it changes nothing.
    expect(await changes("page_preview")).toHaveLength(0);

    await keys.deleteApiKey(web as never, made.key.id);
    expect(await previewPage(token)).toBeNull();
  });

  // ── The second round: replace keeps the old bytes, access, races, pictures ──

  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  async function picture(title: string, folderId: string | null, key: string): Promise<string> {
    const [row] = await db.insert(schema.siteFiles).values({ title, folderId, storageKey: key, filename: `${key}.png`, contentType: "image/png", sizeBytes: PNG.byteLength, contentHash: `hash-${key}` }).returning();
    stored.set(key, PNG);
    return row!.id;
  }
  const previewGate = async (path: string, inner: () => Promise<Response>) => {
    const url = new URL(`http://localhost${path}`);
    const request = new Request(url);
    return onRequest({ request, url, cookies, locals: {}, params: {} }, inner);
  };

  it("keeps a replaced file's old bytes in the bin: Undo and Restore put them back", async () => {
    const { secret } = await keyFor(web);
    const res = await call(secret, "upload_file", { file_name: "paper-v2.pdf", replace_file_id: paper, content_base64: Buffer.from(PDF).toString("base64"), content_type: "application/pdf", request: "new paper" });
    expect(res.isError, res.text).toBe(false);
    const version = (res.json().earlier_version_in_bin as { id: string }).id;
    const kept = (await binRow(version))!;
    expect(kept).toMatchObject({ fileId: paper, title: "Paper one" });
    expect(kept.storageKey).toMatch(/^website\/bin\//);
    expect(new TextDecoder().decode(stored.get(kept.storageKey))).toBe("pdf");
    expect((await fileRow(paper))!.sizeBytes).toBe(PDF.byteLength);

    // Undo puts the old bytes back on the file; the new ones wait in the bin in their turn.
    const [made] = await changes("upload_file");
    const { undoAgentChange } = await import("../../src/services/agent-record.js");
    await undoAgentChange(web as never, made!.id);
    const back = (await fileRow(paper))!;
    expect(back.contentHash).toBe("h1");
    expect(new TextDecoder().decode(stored.get(back.storageKey))).toBe("pdf");
    expect(await binRow(version)).toBeUndefined();
    const [newer] = await db.select().from(schema.siteFilesBin).where(eq(schema.siteFilesBin.fileId, paper));
    expect(stored.get(newer!.storageKey)?.byteLength).toBe(PDF.byteLength);

    // And Restore, on the screen, swaps them again.
    const bin = await import("../../src/services/site-file-bin.js");
    await bin.restoreFile(web as never, newer!.id);
    expect((await fileRow(paper))!.sizeBytes).toBe(PDF.byteLength);
    expect((await bin.listBin(web as never)).map((f) => f.earlierVersionOf)).toEqual(["Paper one"]);
  });

  it("mends a file whose bytes are lost by Replace, keeping no earlier version", async () => {
    stored.delete("paper-one");
    const { secret } = await keyFor(web);
    const res = await call(secret, "upload_file", { file_name: "paper-v2.pdf", replace_file_id: paper, content_base64: Buffer.from(PDF).toString("base64"), content_type: "application/pdf", request: "the lost paper" });
    expect(res.isError, res.text).toBe(false);
    expect(res.json().earlier_version_in_bin).toBeUndefined();
    const mended = (await fileRow(paper))!;
    expect(stored.get(mended.storageKey)?.byteLength).toBe(PDF.byteLength);
    expect(await db.select().from(schema.siteFilesBin)).toHaveLength(0);
  });

  it("never opens a members-only file to everyone on a restore whose folder has gone", async () => {
    const media = await import("../../src/services/site-media.js");
    const bin = await import("../../src/services/site-file-bin.js");
    const [closed] = await db.insert(schema.siteFolders).values({ name: "Members", membersOnly: true }).returning();
    const [open] = await db.insert(schema.siteFolders).values({ name: "Open" }).returning();
    await db.update(schema.siteFiles).set({ folderId: closed!.id }).where(eq(schema.siteFiles.id, paper));
    await media.deleteFile(web as never, paper);
    expect((await binRow(paper))!.membersOnly).toBe(true);
    await db.delete(schema.siteFolders).where(eq(schema.siteFolders.id, closed!.id));
    expect((await bin.listBin(web as never))[0]!.needsFolder).toBe(true);

    // A key is refused; the screen without a folder too.
    const { secret } = await keyFor(web);
    const r = await call(secret, "organise_files", { act: "restore_file", file_id: paper });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("restored in Harbour");
    await expect(bin.restoreFile(web as never, paper)).rejects.toThrow(/choose a folder/);
    expect(await fileRow(paper)).toBeUndefined();

    // The person chooses a folder: an open one once they have said so.
    await expect(bin.restoreFile(web as never, paper, { into: open!.id })).rejects.toThrow(/open to everyone/);
    await bin.restoreFile(web as never, paper, { into: open!.id, openToEveryone: true });
    expect((await fileRow(paper))!.folderId).toBe(open!.id);
  });

  it("asks before a restore into a folder opened since, and refuses a key", async () => {
    const media = await import("../../src/services/site-media.js");
    const bin = await import("../../src/services/site-file-bin.js");
    const [folder] = await db.insert(schema.siteFolders).values({ name: "Members", membersOnly: true }).returning();
    await db.update(schema.siteFiles).set({ folderId: folder!.id }).where(eq(schema.siteFiles.id, paper));
    await media.deleteFile(web as never, paper);
    expect((await bin.listBin(web as never))[0]!.opensToEveryone).toBe(false);
    await db.update(schema.siteFolders).set({ membersOnly: false }).where(eq(schema.siteFolders.id, folder!.id));
    expect((await bin.listBin(web as never))[0]!.opensToEveryone).toBe(true);

    const { secret } = await keyFor(web);
    const r = await call(secret, "organise_files", { act: "restore_file", file_id: paper });
    expect(r.text).toContain("restored in Harbour");
    await expect(bin.restoreFile(web as never, paper)).rejects.toThrow(/open to everyone/);
    expect(await fileRow(paper)).toBeUndefined();

    await bin.restoreFile(web as never, paper, { openToEveryone: true });
    expect((await fileRow(paper))!.folderId).toBe(folder!.id);
  });

  it("asks before an earlier members-only version goes back on a file that is public now", async () => {
    const bin = await import("../../src/services/site-file-bin.js");
    const media = await import("../../src/services/site-media.js");
    const [folder] = await db.insert(schema.siteFolders).values({ name: "Members", membersOnly: true }).returning();
    await db.update(schema.siteFiles).set({ folderId: folder!.id }).where(eq(schema.siteFiles.id, paper));
    const { earlierVersionId } = await media.replaceFileKeeping(web as never, paper, { bytes: PDF, mime: "application/pdf", filename: "paper-v2.pdf" });
    await db.update(schema.siteFiles).set({ folderId: null }).where(eq(schema.siteFiles.id, paper));

    expect((await bin.listBin(web as never))[0]!.opensToEveryone).toBe(true);
    const { secret } = await keyFor(web);
    const r = await call(secret, "organise_files", { act: "restore_file", file_id: earlierVersionId! });
    expect(r.text).toContain("restored in Harbour");
    await expect(bin.restoreFile(web as never, earlierVersionId!)).rejects.toThrow(/open to everyone/);
    await bin.restoreFile(web as never, earlierVersionId!, { openToEveryone: true });
    expect((await bin.listBin(web as never)).map((f) => f.id)).not.toContain(earlierVersionId);
  });

  it("restores once: a second restore, or one after a purge, finds nothing and says so", async () => {
    const media = await import("../../src/services/site-media.js");
    const bin = await import("../../src/services/site-file-bin.js");
    await media.deleteFile(web as never, paper);
    const both = await Promise.allSettled([bin.restoreFile(web as never, paper), bin.restoreFile(web as never, paper)]);
    expect(both.filter((b) => b.status === "fulfilled")).toHaveLength(1);
    // Which refusal the loser gets depends on when it looks: the bin row gone,
    // or the winner's file already back.
    expect(String((both.find((b) => b.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/not in the bin|in the library again/);
    const back = await db.select({ id: schema.siteFiles.id }).from(schema.siteFiles).where(eq(schema.siteFiles.contentHash, (await fileRow(paper))!.contentHash!));
    expect(back).toEqual([{ id: paper }]);
    await media.deleteFile(web as never, paper);
    await bin.purgeFile(web as never, paper);
    await expect(bin.restoreFile(web as never, paper)).rejects.toThrow(/not in the bin/);
    await expect(bin.purgeFile(web as never, paper)).rejects.toThrow(/not in the bin/);
  });

  it("refuses a rename onto a name a binned file's bytes are stored under", async () => {
    const media = await import("../../src/services/site-media.js");
    const a = await picture("Old one", null, "website/images/old-one");
    await db.update(schema.siteFiles).set({ storageKey: "website/images/old-one.png", filename: "old-one.png" }).where(eq(schema.siteFiles.id, a));
    const b = await picture("Other", null, "website/images/other");
    await db.update(schema.siteFiles).set({ storageKey: "website/images/other.png", filename: "other.png" }).where(eq(schema.siteFiles.id, b));
    await media.deleteFile(web as never, a);
    await expect(media.updateFile(web as never, b, { title: "Old one" })).rejects.toThrow(/Another file is stored under that name/);
  });

  it("previews pictures under the link while the site is Signed-in only, only the page's own and never members-only ones", async () => {
    const [closed] = await db.insert(schema.siteFolders).values({ name: "Members", membersOnly: true }).returning();
    const shown = await picture("Shown", null, "shown");
    const hidden = await picture("Hidden", closed!.id, "hidden");
    const other = await picture("Elsewhere", null, "elsewhere");
    const body = `<p>x</p><img src="/api/website/image/${shown}"><img src="/api/website/image/${hidden}">`;
    await db.update(schema.sitePages).set({ draft: { title: "B", heading: "Bursary draft", description: "", body } }).where(eq(schema.sitePages.id, page));
    const { setSiteMode } = await import("../../src/services/settings.js");
    await setSiteMode(boss as never, "signed_in_only");
    try {
      const { secret } = await keyFor(web);
      const link = (await call(secret, "page_preview", { page_id: page })).json().preview_url as string;
      const token = link.split("/").pop()!;
      const { previewPage } = await import("../../src/services/agent-links.js");
      expect(JSON.stringify((await previewPage(token))!.page)).toContain(`/agent-preview/${token}/image/${shown}`);
      const IMAGE = (await import("../../src/pages/agent-preview/[token]/image/[id].js")).GET as unknown as (c: unknown) => Promise<Response>;
      const image = (id: string) => previewGate(`/agent-preview/${token}/image/${id}`, () => IMAGE({ params: { token, id } }));
      const ok = await image(shown);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toBe("image/png");
      expect((await image(hidden)).status).toBe(404);
      expect((await image(other)).status).toBe(404);
      // The preview page passes the gate; the public image address does not, signed out.
      expect((await previewGate(`/agent-preview/${token}`, async () => new Response("page"))).status).toBe(200);
      expect((await previewGate(`/api/website/image/${shown}`, async () => new Response("no"))).status).not.toBe(200);
      // So does the upload link.
      const up = (await call(secret, "upload_link", {})).json().upload_url as string;
      expect((await send(up, PDF, "application/pdf")).status).toBe(200);
    } finally {
      await setSiteMode(boss as never, "public");
    }
  });

  it("previews a Document list's covers under the link too, never a members-only one", async () => {
    const [closed] = await db.insert(schema.siteFolders).values({ name: "Members", membersOnly: true }).returning();
    const cover = await picture("Cover", null, "cover");
    const shut = await picture("Shut cover", closed!.id, "shut");
    const [issues] = await db.insert(schema.siteFolders).values({ name: "Back issues" }).returning();
    await db.insert(schema.siteFiles).values([
      { title: "Issue 1", folderId: issues!.id, storageKey: "issue-1", filename: "issue-1.pdf", contentType: "application/pdf", sizeBytes: 3, contentHash: "i1", coverFileId: cover },
      { title: "Issue 2", folderId: issues!.id, storageKey: "issue-2", filename: "issue-2.pdf", contentType: "application/pdf", sizeBytes: 3, contentHash: "i2", coverFileId: shut },
    ]);
    const body = `<p>x</p><div data-block="documents" data-folder="${issues!.id}"></div>`;
    await db.update(schema.sitePages).set({ draft: { title: "B", heading: "Bursary draft", description: "", body } }).where(eq(schema.sitePages.id, page));
    const { secret } = await keyFor(web);
    const token = ((await call(secret, "page_preview", { page_id: page })).json().preview_url as string).split("/").pop()!;
    const { previewCovers } = await import("../../src/services/agent-links.js");
    expect(previewCovers(token)(cover)).toBe(`/agent-preview/${token}/image/${cover}`);
    const IMAGE = (await import("../../src/pages/agent-preview/[token]/image/[id].js")).GET as unknown as (c: unknown) => Promise<Response>;
    expect((await IMAGE({ params: { token, id: cover } })).status).toBe(200);
    expect((await IMAGE({ params: { token, id: shut } })).status).toBe(404);
  });

  it("refuses to preview the homepage, and a read-only Website key an upload link", async () => {
    const [home] = await db.insert(schema.sitePages).values({ slug: "", draft: { title: "Home", heading: "Home", description: "", body: "" } }).returning();
    const { secret } = await keyFor(web);
    const r = await call(secret, "page_preview", { page_id: home!.id });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("change_named_page");

    const { KEY_CAPABILITIES: caps } = await import("../../src/lib/api-key-grants.js");
    const readOnly = Object.fromEntries(
      caps.flatMap((c) => {
        const g = grantOf(web, c);
        const l = typeof g === "string" ? g : g.level;
        return l === "none" ? [] : [[c, c.startsWith("website") ? "read" : l]];
      }),
    );
    const viewer = await keyFor(web, readOnly);
    const refused = await call(viewer.secret, "upload_link", {});
    expect(refused.isError).toBe(true);
    expect(await db.select().from(schema.agentLinks)).toHaveLength(0);
    // It may still look.
    expect((await call(viewer.secret, "page_preview", { page_id: page })).isError).toBe(false);
  });

  it("ends the links on time (an hour to upload, 15 minutes to look) and while the key is paused", async () => {
    const { secret, key } = await keyFor(web);
    const t0 = Date.now();
    const up = (await call(secret, "upload_link", {})).json();
    const look = (await call(secret, "page_preview", { page_id: page })).json();
    const mins = (iso: unknown) => (new Date(iso as string).getTime() - t0) / 60_000;
    expect(mins(up.expires_at)).toBeGreaterThan(59);
    expect(mins(up.expires_at)).toBeLessThan(61);
    expect(mins(look.expires_at)).toBeGreaterThan(14);
    expect(mins(look.expires_at)).toBeLessThan(16);
    const { previewPage } = await import("../../src/services/agent-links.js");
    const token = (look.preview_url as string).split("/").pop()!;

    // Paused: both dead while it is.
    await db.update(schema.apiKeys).set({ pausedAt: new Date() }).where(eq(schema.apiKeys.id, key.id));
    expect(await previewPage(token)).toBeNull();
    expect((await send(up.upload_url as string, PDF, "application/pdf")).status).toBe(404);
    await db.update(schema.apiKeys).set({ pausedAt: null }).where(eq(schema.apiKeys.id, key.id));
    expect(await previewPage(token)).not.toBeNull();

    // Past their time: dead.
    await db.update(schema.agentLinks).set({ expiresAt: sql`now() - interval '1 second'` });
    expect(await previewPage(token)).toBeNull();
    expect((await send(up.upload_url as string, PDF, "application/pdf")).status).toBe(404);
  });

  it("says at a key's dry run that a restore which opens a file would be refused, and ignores a key's flag", async () => {
    const media = await import("../../src/services/site-media.js");
    const bin = await import("../../src/services/site-file-bin.js");
    const [closed] = await db.insert(schema.siteFolders).values({ name: "Members", membersOnly: true }).returning();
    await db.update(schema.siteFiles).set({ folderId: closed!.id }).where(eq(schema.siteFiles.id, paper));
    await media.deleteFile(web as never, paper);
    await db.update(schema.siteFolders).set({ membersOnly: false }).where(eq(schema.siteFolders.id, closed!.id));
    const { secret } = await keyFor(web);

    const dry = await call(secret, "organise_files", { act: "restore_file", file_id: paper, dry_run: true });
    expect(dry.isError).toBe(true);
    expect(dry.text).toContain("restored in Harbour");
    // The tool takes no such argument, and the service would not listen to one.
    const flagged = await call(secret, "organise_files", { act: "restore_file", file_id: paper, openToEveryone: true });
    expect(flagged.isError).toBe(true);
    expect(flagged.text).toContain("Input validation");
    await expect(bin.restoreFile({ ...web, viaKey: { id: "k", name: "Claude", grants: { website: "edit" } } } as never, paper, { openToEveryone: true })).rejects.toThrow(/restored in Harbour/);
    expect(await fileRow(paper)).toBeUndefined();
  });

  it("lets a key make a restore that narrows who may open the file", async () => {
    const media = await import("../../src/services/site-media.js");
    await media.deleteFile(web as never, paper);
    await db.update(schema.siteFolders).set({ membersOnly: true }).where(eq(schema.siteFolders.id, folder));
    const { secret } = await keyFor(web);
    const r = await call(secret, "organise_files", { act: "restore_file", file_id: paper });
    expect(r.isError, r.text).toBe(false);
    expect((await fileRow(paper))!.folderId).toBe(folder);
  });

  it("opens a file from the screen's route only when the flag is true itself", async () => {
    const media = await import("../../src/services/site-media.js");
    const { POST: restore } = await import("../../src/pages/api/website/bin/[id].js");
    await db.update(schema.siteFolders).set({ membersOnly: true }).where(eq(schema.siteFolders.id, folder));
    await media.deleteFile(web as never, paper);
    await db.update(schema.siteFolders).set({ membersOnly: false }).where(eq(schema.siteFolders.id, folder));
    const press = (body: unknown) =>
      restore({ params: { id: paper }, locals: { actor: web }, request: new Request("http://localhost/api", { method: "POST", body: JSON.stringify(body) }) } as never) as Promise<Response>;

    for (const body of [{}, { openToEveryone: "true" }, { openToEveryone: 1 }]) expect((await press(body)).status).toBe(400);
    expect(await fileRow(paper)).toBeUndefined();
    expect((await press({ openToEveryone: true })).status).toBe(200);
    expect(await fileRow(paper)).toBeDefined();
  });

  it("sees a folder opened while the restore was on its way, and opens nothing", async () => {
    const media = await import("../../src/services/site-media.js");
    const bin = await import("../../src/services/site-file-bin.js");
    await db.update(schema.siteFolders).set({ membersOnly: true }).where(eq(schema.siteFolders.id, folder));
    await media.deleteFile(web as never, paper);

    let restoring: Promise<unknown> | undefined;
    await db.transaction(async (tx) => {
      await tx.update(schema.siteFolders).set({ membersOnly: false }).where(eq(schema.siteFolders.id, folder));
      // Its first check still reads the folder as members only; the second waits for this commit.
      restoring = bin.restoreFile(web as never, paper).catch((e: unknown) => e);
      await new Promise((done) => setTimeout(done, 500));
    });
    expect(String(await restoring)).toMatch(/open to everyone/);
    expect(await fileRow(paper)).toBeUndefined();
    expect(await binRow(paper)).toBeDefined();
  });
});
