import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// 🛑 Set BEFORE services/storage.ts is imported: it reads STORAGE_DIR at load.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-member-photo-"));

// A delete that can be made to fail, over the real storage for everything else.
const storage = vi.hoisted(() => ({ failKeys: [] as string[] }));
vi.mock("../../src/services/storage.js", async (orig) => {
  const real = await orig<typeof import("../../src/services/storage.js")>();
  return { ...real, deleteObject: async (...a: Parameters<typeof real.deleteObject>) => (storage.failKeys.includes(a[0]) ? false : real.deleteObject(...a)) };
});

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("member profile photo: a failed storage delete (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let photo: typeof import("../../src/services/members-photo.js");
  let store: typeof import("../../src/services/storage.js");
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const id = "00000000-0000-0000-0000-00000000e0a1";
  const self = { id, role: "member" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    photo = await import("../../src/services/members-photo.js");
    store = await import("../../src/services/storage.js");
  });
  afterAll(async () => resetDb());

  const path = async () => (await db.select({ p: schema.members.avatarPath }).from(schema.members).where(eq(schema.members.id, id)))[0]!.p;

  beforeEach(async () => {
    await resetDb();
    storage.failKeys = [];
    await db.insert(schema.members).values({ id, email: "ph@example.org", firstName: "Pat", lastName: "Hoto" });
  });

  it("🛑 replace: keeps the column on the old key and removes the new object", async () => {
    const oldKey = `members/${id}/avatar.jpg`;
    expect(await store.putObject(oldKey, new Uint8Array(PNG), "image/jpeg")).toBe(true);
    await db.update(schema.members).set({ avatarPath: oldKey }).where(eq(schema.members.id, id));
    storage.failKeys = [oldKey];
    expect(await photo.uploadMemberPhoto(self as never, id, new Uint8Array(PNG), "image/png")).toEqual({ ok: false, reason: "storage" });
    expect(await path()).toBe(oldKey);
    storage.failKeys = [];
    expect(await store.getObject(oldKey)).not.toBeNull();
    expect(await store.getObject(`members/${id}/avatar.png`), "the new object was left behind").toBeNull();
    expect(await photo.uploadMemberPhoto(self as never, id, new Uint8Array(PNG), "image/png")).toMatchObject({ ok: true });
    expect(await path()).toBe(`members/${id}/avatar.png`);
    expect(await store.getObject(oldKey)).toBeNull();
  });

  it("reports the stranded key when rollback of the new photo also fails", async () => {
    const oldKey = `members/${id}/avatar.jpg`;
    const newKey = `members/${id}/avatar.png`;
    expect(await store.putObject(oldKey, new Uint8Array(PNG), "image/jpeg")).toBe(true);
    await db.update(schema.members).set({ avatarPath: oldKey }).where(eq(schema.members.id, id));
    storage.failKeys = [oldKey, newKey];
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await photo.uploadMemberPhoto(self as never, id, new Uint8Array(PNG), "image/png")).toEqual({ ok: false, reason: "storage" });
      expect(await path()).toBe(oldKey);
      expect(await store.getObject(newKey)).not.toBeNull();
      expect(error).toHaveBeenCalledWith(`[photo-bin] Rollback failed; stranded storage key: ${newKey}`);
    } finally {
      error.mockRestore();
      storage.failKeys = [];
      await store.deleteObject(newKey, { everywhere: true });
      await store.deleteObject(oldKey, { everywhere: true });
    }
  });

  it("🛑 remove: reports storage and keeps the column when the delete fails", async () => {
    expect(await photo.uploadMemberPhoto(self as never, id, new Uint8Array(PNG), "image/png")).toMatchObject({ ok: true });
    const key = await path();
    storage.failKeys = [key!];
    expect(await photo.removeMemberPhoto(self as never, id)).toBe("storage");
    expect(await path()).toBe(key);
    storage.failKeys = [];
    expect(await photo.removeMemberPhoto(self as never, id)).toBe("removed");
    expect(await path()).toBeNull();
  });
});
