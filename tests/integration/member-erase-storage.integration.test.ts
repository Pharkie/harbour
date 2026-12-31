import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Erasing a member with R2 switched on, as the box runs.
//
// The dialog tells the office a person's uploaded files are deleted today, and
// they pass that on. So each file must leave R2 AND the box's own copy (the
// nightly mirror puts every R2 file on the volume and never deletes), and if
// R2 refuses one the erase must stop with the record whole, rather than erase
// the person and leave a file of theirs behind.
//
// 🛑 SET BEFORE THE SERVICES ARE IMPORTED: storage reads its config once, at
// module load. The keys are strings and `globalThis.fetch` is replaced, so
// nothing reaches Cloudflare.
const ENV = {
  R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  R2_ACCESS_KEY_ID: "key",
  R2_SECRET_ACCESS_KEY: "secret",
  R2_BUCKET: "harbour-test",
  STORAGE_DIR: mkdtempSync(join(tmpdir(), "harbour-erase-r2-")),
} as const;
const before: Record<string, string | undefined> = {};
for (const [k, v] of Object.entries(ENV)) {
  before[k] = process.env[k];
  process.env[k] = v;
}

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("erasing a member's files with R2 on (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/member-erase.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let actor: { id: string; role: "superadmin" };
  let memberId: string;
  const realFetch = globalThis.fetch;
  /** What R2 answers a DELETE with. */
  let r2Status = 204;
  /** When set, R2 refuses only keys containing this. */
  let refuseOnly: string | null = null;
  let deletes: string[] = [];
  /** What R2 answers a listing with. */
  let listStatus = 200;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/member-erase.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    r2Status = 204;
    refuseOnly = null;
    deletes = [];
    listStatus = 200;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const req = input as Request;
      const url = typeof input === "string" ? input : (req?.url ?? String(input));
      if (!url.includes("r2.cloudflarestorage.com")) throw new Error(`unexpected fetch in this test: ${url}`);
      if (req.method === "GET") return new Response("<ListBucketResult></ListBucketResult>", { status: listStatus });
      if (req.method !== "DELETE") throw new Error(`unexpected ${req.method} to R2 in this test`);
      deletes.push(url);
      const status = refuseOnly && !url.includes(refuseOnly) ? 204 : r2Status;
      return new Response(status === 204 ? null : "AccessDenied", { status });
    }) as typeof fetch;
    vi.spyOn(console, "error").mockImplementation(() => {});

    const [staff] = await db.insert(schema.members).values({ email: "o@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };
    const [m] = await db.insert(schema.members).values({ email: "m@example.org", firstName: "Maya", lastName: "Kosch" }).returning({ id: schema.members.id });
    memberId = m!.id;
  });

  /** A photograph in R2, with the copy the nightly mirror left on the volume. */
  async function withPhoto(): Promise<string> {
    const key = `members/${memberId}/avatar.jpg`;
    const onVolume = join(ENV.STORAGE_DIR, key);
    mkdirSync(dirname(onVolume), { recursive: true });
    writeFileSync(onVolume, new Uint8Array([1, 2, 3]));
    await db.update(schema.members).set({ avatarPath: key }).where(eq(schema.members.id, memberId));
    return onVolume;
  }

  const exists = async () => (await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.id, memberId))).length === 1;

  it("deletes the file from R2 and from the box's copy", async () => {
    const onVolume = await withPhoto();
    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: true });
    expect(deletes).toEqual([expect.stringContaining(`/harbour-test/members/${memberId}/avatar.jpg`)]);
    expect(existsSync(onVolume), "the box's copy outlived the erasure").toBe(false);
    expect(await exists()).toBe(false);
  });

  it("deletes the speaker photo from R2 and from the box's copy, as it does the avatar", async () => {
    const key = `members/${memberId}/speaker.jpg`;
    const onVolume = join(ENV.STORAGE_DIR, key);
    mkdirSync(dirname(onVolume), { recursive: true });
    writeFileSync(onVolume, new Uint8Array([1, 2, 3]));
    await db.update(schema.members).set({ speakerPhotoPath: key }).where(eq(schema.members.id, memberId));
    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: true });
    expect(deletes).toEqual([expect.stringContaining(`/harbour-test/${key}`)]);
    expect(existsSync(onVolume), "the speaker photo outlived the erasure").toBe(false);
    expect(await exists()).toBe(false);
  });

  it("🛑 stops with the record whole when R2 refuses, and erases on the next try", async () => {
    const onVolume = await withPhoto();
    r2Status = 403;
    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: false, reason: "storage" });
    expect(await exists(), "a person was erased with a file of theirs left behind").toBe(true);
    expect(existsSync(onVolume)).toBe(true);
    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.deleted"));
    expect(audit, "Activity says erased when nothing was").toHaveLength(0);

    r2Status = 204;
    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: true });
    expect(await exists()).toBe(false);
    expect(existsSync(onVolume)).toBe(false);
  });

  it("🛑 deletes a merged duplicate's file too, and a refusal on it stops the whole erase", async () => {
    const merge = await import("../../src/services/member-merge.js");
    const [d] = await db.insert(schema.members).values({ email: "d@example.org", firstName: "Maya", lastName: "Kosch" }).returning({ id: schema.members.id });
    const dupKey = `members/${d!.id}/avatar.jpg`;
    const onVolume = join(ENV.STORAGE_DIR, dupKey);
    mkdirSync(dirname(onVolume), { recursive: true });
    writeFileSync(onVolume, new Uint8Array([1, 2, 3]));
    await db.update(schema.members).set({ avatarPath: dupKey }).where(eq(schema.members.id, d!.id));
    await merge.mergeMembers(actor, memberId, d!.id);

    r2Status = 403;
    refuseOnly = d!.id;
    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: false, reason: "storage" });
    expect(await exists(), "the person was erased with their duplicate's file left behind").toBe(true);
    expect(existsSync(onVolume)).toBe(true);

    r2Status = 204;
    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: true });
    expect(deletes.some((u) => u.includes(dupKey))).toBe(true);
    expect(existsSync(onVolume), "the duplicate's file outlived the erasure").toBe(false);
    const left = await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.id, d!.id));
    expect(left).toHaveLength(0);
  });

  it("🛑 keeps the bin rows of a folder it could not list, and tells the superadmins", async () => {
    const notice = await import("../../src/services/staff-change-notice.js");
    const sent = vi.spyOn(notice, "sendStaffNotice").mockResolvedValue(true);
    const { sweepErasedPhotos } = await import("../../src/services/photo-bin.js");
    const bin = async () => db.select({ id: schema.siteFilesBin.id }).from(schema.siteFilesBin);
    await db.insert(schema.siteFilesBin).values({ id: crypto.randomUUID(), row: { photoOf: memberId, kind: "profile" }, title: "Profile photo", storageKey: `members/${memberId}/bin/x.jpg`, fileId: memberId, membersOnly: true });
    listStatus = 403;
    expect(await sweepErasedPhotos([memberId])).toEqual([memberId]);
    expect(await bin()).toHaveLength(1);
    expect(deletes, "the file the row names was not tried").toEqual([expect.stringContaining(`members/${memberId}/bin/x.jpg`)]);

    expect(await svc.eraseMember(actor, memberId, "Maya Kosch")).toEqual({ ok: true });
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ what: expect.stringContaining(`members/${memberId}/`) }));
    const [entry] = await db.select({ detail: schema.auditLog.detail }).from(schema.auditLog).where(eq(schema.auditLog.action, "member.erase_files_left"));
    expect(entry!.detail).toEqual({ folders: [`members/${memberId}/`] });
    sent.mockRestore();

    listStatus = 200;
    expect(await sweepErasedPhotos([memberId])).toEqual([]);
    expect(await bin()).toHaveLength(0);
  });

  it("gives up on R2 after a deadline, as a refusal", async () => {
    const storage = await import("../../src/services/storage.js");
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    const answering = globalThis.fetch;
    globalThis.fetch = (async (req: Request) => {
      req.signal.throwIfAborted();
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    expect(await storage.deleteObject("members/a/x.jpg")).toBe(false);
    expect(await storage.putObject("members/a/x.jpg", new Uint8Array([1]), "image/jpeg")).toBe(false);
    expect(await storage.readObject("members/a/x.jpg")).toEqual({ status: "unreadable" });
    globalThis.fetch = answering;
    timeout.mockRestore();
  });
});
