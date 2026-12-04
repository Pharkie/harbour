import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// findOrCreateMemberByEmail assigns a unique directory slug on creation (so a
// guest-purchase member is directory-/sitemap-addressable without a backfill),
// and de-duplicates on name collision. Needs a real Postgres.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("findOrCreateMemberByEmail slug-on-create (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let findOrCreateMemberByEmail: typeof import("../../src/services/members.js")["findOrCreateMemberByEmail"];
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    ({ findOrCreateMemberByEmail } = await import("../../src/services/members.js"));
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  const slugOf = async (id: string) =>
    (await db.select({ slug: schema.members.slug }).from(schema.members).where(eq(schema.members.id, id)).limit(1))[0]?.slug;

  it("mints a name-based slug, de-duplicating on collision", async () => {
    const a = await findOrCreateMemberByEmail("jane.smith@example.com", "Jane Smith");
    expect(a.created).toBe(true);
    expect(await slugOf(a.id)).toBe("jane-smith");

    // A different person with the same name gets a distinct slug.
    const b = await findOrCreateMemberByEmail("jane.smith2@example.com", "Jane Smith");
    expect(await slugOf(b.id)).toBe("jane-smith-2");
  });

  it("doesn't touch an existing member (idempotent by email)", async () => {
    const first = await findOrCreateMemberByEmail("x@example.com", "First Name");
    const again = await findOrCreateMemberByEmail("X@Example.com", "Different Name");
    expect(again.created).toBe(false);
    expect(again.id).toBe(first.id);
    expect(await slugOf(first.id)).toBe("first-name");
  });
});
