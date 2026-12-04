import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The author register: rename, merge, delete, and the identity keys all three
// move. The manual path these replace is docs/journal-content-corrections.md,
// "Author name changes" — hand-written SQL plus a `source_ref` recompute.
describe.skipIf(!hasDb)("journal authors (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal-authors.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal-authors.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  async function seed() {
    const [issue] = await db.insert(schema.journalIssues).values({ volume: 37, number: 2, title: "Autumn", slug: "ea-37-2" }).returning();
    const [one] = await db.insert(schema.journalArticles).values({ title: "Being and the clinic", slug: "being-and-the-clinic", access: "open", issueId: issue!.id }).returning();
    const [two] = await db.insert(schema.journalArticles).values({ title: "A phenomenology of waiting", slug: "waiting", access: "open", issueId: issue!.id }).returning();
    // The same person, twice: one row from the OJS migration and one the
    // pipeline importer minted from a differently spelled byline.
    const [keep] = await db.insert(schema.journalAuthors).values({ name: "Jane Smith", sourceRef: "ojs:author:jane-smith", affiliation: "Regent's" }).returning();
    const [dupe] = await db.insert(schema.journalAuthors).values({ name: "J. Smith", sourceRef: "name:j-smith", orcid: "https://orcid.org/0000-0002-1825-0097" }).returning();
    await db.insert(schema.articleAuthors).values([
      { articleId: one!.id, authorId: keep!.id, position: 0 },
      { articleId: two!.id, authorId: dupe!.id, position: 0 },
    ]);
    return { issue: issue!, one: one!, two: two!, keep: keep!, dupe: dupe! };
  }

  it("recomputes source_ref on a rename and leaves the old key as an alias", async () => {
    const { keep } = await seed();
    await svc.updateAuthor(admin, keep.id, { name: "Jane Doe" });

    const [row] = await db.select().from(schema.journalAuthors).where(eq(schema.journalAuthors.id, keep.id));
    expect(row!.name).toBe("Jane Doe");
    expect(row!.sourceRef).toBe("ojs:author:jane-doe");

    // The old key still reaches her, so a byline upstream that has not been
    // renamed resolves onto this row rather than minting a stranger.
    expect(await svc.resolveAuthorKey("ojs:author:jane-smith")).toBe(keep.id);
    expect(await svc.resolveAuthorKey("ojs:author:jane-doe")).toBe(keep.id);
  });

  it("stores an ORCID iD in the one form every reader takes, and refuses one with a wrong check character", async () => {
    const { keep } = await seed();
    // `orcid.org/...` with no scheme is what people paste from a profile page.
    await svc.updateAuthor(admin, keep.id, { orcid: "orcid.org/0000-0002-1825-0097" });
    const [row] = await db.select({ orcid: schema.journalAuthors.orcid }).from(schema.journalAuthors).where(eq(schema.journalAuthors.id, keep.id));
    expect(row!.orcid).toBe("https://orcid.org/0000-0002-1825-0097");

    // The right shape with one digit wrong: saved, it would be dropped from
    // every Crossref deposit in silence.
    await expect(svc.updateAuthor(admin, keep.id, { orcid: "0000-0002-1825-0098" })).rejects.toThrow(/mistyped character/);
    await expect(svc.updateAuthor(admin, keep.id, { orcid: "1825-0097" })).rejects.toThrow(/isn’t an ORCID iD/);
  });

  it("refuses a rename onto another live author's key, naming the merge instead", async () => {
    const { keep, dupe } = await seed();
    // Give the duplicate the key "Jane Smith" would recompute to.
    await db.update(schema.journalAuthors).set({ sourceRef: "ojs:author:jane-doe" }).where(eq(schema.journalAuthors.id, dupe.id));
    await expect(svc.updateAuthor(admin, keep.id, { name: "Jane Doe" })).rejects.toThrow(/Merge the two records instead/);
  });

  it("moves the articles, keeps what the survivor lacks, and redirects the merged key", async () => {
    const { one, two, keep, dupe } = await seed();

    const plan = await svc.planAuthorMerge(admin, dupe.id, keep.id);
    expect(plan.articles.map((a) => a.title)).toEqual(["A phenomenology of waiting"]);
    expect(plan.articles.every((a) => !a.alreadyOnSurvivor)).toBe(true);
    expect(plan.adopts).toEqual(["ORCID iD"]); // the survivor has an affiliation already

    const result = await svc.mergeAuthors(admin, dupe.id, keep.id);
    expect(result.movedArticles).toBe(1);
    expect(result.droppedDuplicateBylines).toBe(0);
    // A correction (the default): the misspelling survives nowhere.
    expect(result.printedNamesKept).toBe(0);
    const [moved] = await db.select({ printedName: schema.articleAuthors.printedName }).from(schema.articleAuthors).where(eq(schema.articleAuthors.articleId, two.id));
    expect(moved!.printedName).toBeNull();

    // The merged-away row is gone and both articles carry the survivor.
    expect(await db.select().from(schema.journalAuthors).where(eq(schema.journalAuthors.id, dupe.id))).toHaveLength(0);
    const bylines = await db
      .select({ articleId: schema.articleAuthors.articleId })
      .from(schema.articleAuthors)
      .where(eq(schema.articleAuthors.authorId, keep.id))
      .orderBy(asc(schema.articleAuthors.articleId));
    expect(bylines.map((b) => b.articleId).sort()).toEqual([one.id, two.id].sort());

    // The survivor took the ORCID iD it had none of, and kept its own affiliation.
    const [survivor] = await db.select().from(schema.journalAuthors).where(eq(schema.journalAuthors.id, keep.id));
    expect(survivor!.orcid).toBe("https://orcid.org/0000-0002-1825-0097");
    expect(survivor!.affiliation).toBe("Regent's");

    // The redirect: the merged-away key now reaches the survivor, so re-running
    // the importer does not resurrect the row the merge took out.
    expect(await svc.resolveAuthorKey("name:j-smith")).toBe(keep.id);
    const importer = await import("../../src/services/journal-import.js");
    const ids = await importer.upsertJatsAuthors([{ name: "J. Smith", given: "J.", surname: "Smith", affiliation: null, orcid: null }]);
    expect(ids.get(importer.authorKey("J. Smith"))).toBe(keep.id);
    expect(await db.select().from(schema.journalAuthors)).toHaveLength(1);
  });

  it("keeps the name each moved article was printed under when asked, and a re-saved byline keeps it", async () => {
    const { one, two, keep, dupe } = await seed();
    const result = await svc.mergeAuthors(admin, dupe.id, keep.id, { keepPrintedNames: true });
    expect(result.printedNamesKept).toBe(1);

    const printed = async () =>
      new Map(
        (await db.select({ articleId: schema.articleAuthors.articleId, printedName: schema.articleAuthors.printedName }).from(schema.articleAuthors)).map((r) => [r.articleId, r.printedName]),
      );
    // The moved byline keeps "J. Smith"; the survivor's own byline is untouched.
    expect((await printed()).get(two.id)).toBe("J. Smith");
    expect((await printed()).get(one.id)).toBeNull();
    expect((await svc.getAuthorForAdmin(admin, keep.id))!.printedNames).toEqual(["J. Smith"]);

    // Replacing the byline (an editor's save, a re-import) keeps it unless told.
    const byline = await import("../../src/services/article-byline.js");
    await byline.replaceByline(db, two.id, [keep.id]);
    expect((await printed()).get(two.id)).toBe("J. Smith");
    await byline.replaceByline(db, two.id, [keep.id], { [keep.id]: "" });
    expect((await printed()).get(two.id)).toBeNull();
  });

  it("refuses to merge an author into itself", async () => {
    const { keep } = await seed();
    await expect(svc.mergeAuthors(admin, keep.id, keep.id)).rejects.toThrow(/two different authors/);
  });

  it("deletes only an author on no articles", async () => {
    const { keep, dupe } = await seed();
    await expect(svc.deleteAuthor(admin, keep.id)).rejects.toThrow(/Merge into another author instead/);

    const [spare] = await db.insert(schema.journalAuthors).values({ name: "Never Published", sourceRef: "name:never-published" }).returning();
    await svc.deleteAuthor(admin, spare!.id);
    expect(await db.select().from(schema.journalAuthors).where(eq(schema.journalAuthors.id, spare!.id))).toHaveLength(0);

    // The refusal left the other one alone.
    expect(await db.select().from(schema.journalAuthors).where(eq(schema.journalAuthors.id, dupe.id))).toHaveLength(1);
  });

});
