import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// 🛑 Set BEFORE services/storage.ts is imported: it reads STORAGE_DIR once, at
// module load, and defaults to /data/uploads, which does not exist here.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-photo-authz-"));

import { STAFF_ROLES, roleCan } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Who may replace a member's headshot.
//
// Roles are scoped, so "any actor whose role is not `member`" is not the same
// thing as "staff who manage people": as that gate, `website_editor` — the
// role documented in lib/capabilities.ts as the one that can see no person
// record at all — could POST to /api/members/<any id>/photo and replace it, and
// so could `journal_admin` and `events_admin`. A photograph is part of the
// person's record and is published on the directory, so replacing one is a
// people WRITE.
//
// 🛑 The role list here is derived from the REAL matrix, not typed out beside
// it. Typing it would mean this test and capabilities.ts could drift apart
// while both looked right, and a role added later would be silently untested.
describe.skipIf(!hasDb)("member photo authorization (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let members: typeof import("../../src/services/members.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let subjectId: string;

  // A 1x1 PNG. Real bytes, so the downscale/re-encode path runs rather than
  // being short-circuited by a validation failure before the gate matters.
  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );

  beforeAll(async () => {
    db = await getTestDb();
    members = await import("../../src/services/members.js");
    schema = await import("../../src/db/schema/index.js");
    const [row] = await db
      .insert(schema.members)
      .values({ email: "photo-subject@example.org", firstName: "Photo", lastName: "Subject" })
      .returning({ id: schema.members.id });
    subjectId = row!.id;
  });
  afterAll(async () => {
    await resetDb();
  });

  const upload = (actor: { id: string; role: string }) =>
    members.uploadMemberPhoto(actor as never, subjectId, new Uint8Array(PNG), "image/png");

  const writers = STAFF_ROLES.filter((r) => roleCan(r, "people", "write"));
  const nonWriters = STAFF_ROLES.filter((r) => !roleCan(r, "people", "write"));

  it("has both kinds of role to test, or it is proving nothing", () => {
    expect(writers.length).toBeGreaterThan(0);
    expect(nonWriters.length).toBeGreaterThan(0);
    // The tightest case, named so a rename shows up here rather than silently
    // dropping the only role with no people access at all.
    expect(nonWriters).toContain("website_editor");
  });

  it.each(writers)("lets %s replace another member's photo", async (role) => {
    const r = await upload({ id: crypto.randomUUID(), role });
    expect(r.ok).toBe(true);
  });

  it.each(nonWriters)("refuses %s another member's photo", async (role) => {
    await expect(upload({ id: crypto.randomUUID(), role })).rejects.toThrow(/access to this area/i);
  });

  it("refuses a plain member somebody else's photo", async () => {
    await expect(upload({ id: crypto.randomUUID(), role: "member" })).rejects.toThrow();
  });

  it("still lets a member manage their own", async () => {
    const r = await members.uploadMemberPhoto(
      { id: subjectId, role: "member" } as never,
      subjectId,
      new Uint8Array(PNG),
      "image/png",
    );
    expect(r.ok).toBe(true);
  });
});
