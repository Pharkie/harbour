import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();
if (hasDb) await getTestDb();

describe.skipIf(!hasDb)("setCitationFields (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let svc: typeof import("../../src/services/journal-citation-fields.js");
  let id: string;
  const RAW = "Kvale, S. (1994). Ten standard objections.";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    svc = await import("../../src/services/journal-citation-fields.js");
  });
  beforeEach(async () => {
    await resetDb();
    const [a] = await db.insert(schema.journalArticles).values({ title: "T", slug: "t", bodyHtml: "<p>x</p>" }).returning();
    const [c] = await db.insert(schema.citations).values({ articleId: a!.id, position: 0, rawText: RAW }).returning();
    id = c!.id;
  });
  const year = { field: "year", spanStart: 11, spanEnd: 15, value: "1994", source: "parser" };
  const fieldsOf = () => db.select().from(schema.citationFields).where(eq(schema.citationFields.citationId, id));

  it("writes fields with no meta at all", async () => {
    await svc.setCitationFields(db, id, [year]);
    expect(await fieldsOf()).toHaveLength(1);
  });

  it("refuses an ordinal a smallint cannot hold, and leaves the old fields", async () => {
    await svc.setCitationFields(db, id, [year]);
    await expect(svc.setCitationFields(db, id, [{ ...year, ordinal: 40000 }])).rejects.toThrow(/ordinal/);
    expect(await fieldsOf()).toHaveLength(1);
  });

  it("never overwrites a person's fields or meta with a parser write", async () => {
    await svc.setCitationFields(db, id, [{ ...year, source: "person" }], { kind: "book", source: "person", placed: true });
    await svc.setCitationFields(db, id, [{ ...year, value: "1994", source: "parser" }, { field: "author", spanStart: 0, spanEnd: 5, value: "Kvale", source: "parser" }], { kind: "article", source: "parser", placed: false });
    const rows = await fieldsOf();
    expect(rows.map((r) => [r.field, r.source]).sort()).toEqual([["author", "parser"], ["year", "person"]]);
    const [c] = await db.select().from(schema.citations).where(eq(schema.citations.id, id));
    expect(c).toMatchObject({ kind: "book", source: "person", placed: true });
  });
  it("readReferences renders a placed reference with its markup and passes the strip check", async () => {
    const { renderReference, stripCheck } = await import("../../src/lib/journal-references.js");
    const title = "Ten standard objections";
    const at = RAW.indexOf(title);
    await svc.setCitationFields(db, id, [{ field: "title", spanStart: at, spanEnd: at + title.length, value: title, source: "parser" }], { kind: "book", placed: true, source: "parser" });
    const [r] = await svc.readReferences(db);
    expect(r!.html).toBe("Kvale, S. (1994). <cite>Ten standard objections</cite>.");
    expect(r!.plain).toBe(RAW);
    expect(stripCheck(RAW, renderReference(r!.text, { kind: r!.kind, placed: r!.placed, fields: r!.fields }))).toBe(true);
  });

  it("readReferences gives an unclassified reference as escaped raw text", async () => {
    const [r] = await svc.readReferences(db, (await db.select().from(schema.citations))[0]!.articleId);
    expect(r).toMatchObject({ html: RAW, placed: false, kind: null });
  });
});
