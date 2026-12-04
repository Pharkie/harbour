import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// deleteArticles: admin-only, removes the article and cascades its children
// (galley rows). Needs a real Postgres for the FK cascade.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("deleteArticles (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const admin = { id: "00000000-0000-0000-0000-000000000001", role: "superadmin" as const };

  const mkArticle = async (slug: string) => {
    const [a] = await db.insert(schema.journalArticles).values({ title: `T ${slug}`, slug }).returning({ id: schema.journalArticles.id });
    await db.insert(schema.articleGalleys).values({ articleId: a!.id, format: "pdf", fileKey: `journal/${a!.id}/pdf.pdf`, mime: "application/pdf" });
    return a!.id;
  };

  it("deletes many, cascading their galley rows, and returns the count, ignoring bad ids", async () => {
    const a = await mkArticle("a");
    const b = await mkArticle("b");
    const n = await svc.deleteArticles(admin, [a, b, "not-a-uuid"]);
    expect(n).toBe(2);
    expect(await db.select().from(schema.journalArticles)).toHaveLength(0);
    expect(await db.select().from(schema.articleGalleys)).toHaveLength(0);
  });

  it("rejects a non-admin", async () => {
    const id = await mkArticle("safe");
    await expect(svc.deleteArticles({ id: "x", role: "member" }, [id])).rejects.toThrow();
    expect(await db.select().from(schema.journalArticles).where(eq(schema.journalArticles.id, id))).toHaveLength(1);
  });
});
