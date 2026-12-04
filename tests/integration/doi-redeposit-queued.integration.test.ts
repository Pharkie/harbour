import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// What the cut-over re-deposit QUEUES once the Crossref creds are set: every
// article DOI and every issue's own DOI whose registered URL is stale, and
// nothing else. doi-redeposit.integration.test.ts covers the dormant gate.
//
// The creds are faked through a mock of lib/env.js (scoped to this file, unlike
// a process.env write) and the deposit URL points at a closed local port, so
// nothing here can reach Crossref. The queue is mocked to record what was sent.

vi.mock("../../src/lib/env.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/lib/env.js")>();
  const fake: Record<string, string> = {
    CROSSREF_DEPOSITOR_USER: "test-depositor",
    CROSSREF_DEPOSITOR_PASS: "test-password",
    CROSSREF_DEPOSIT_URL: "http://127.0.0.1:9/deposits",
    CROSSREF_STATUS_URL: "http://127.0.0.1:9/status",
  };
  return { ...actual, env: (name: string) => fake[name] ?? actual.env(name) };
});

const queued: unknown[] = [];
vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return {
    ...actual,
    enqueueDoiDeposit: async (target: unknown) => void queued.push(target),
    enqueueDoiStatusCheck: async () => undefined,
  };
});

describe.skipIf(!hasDb)("DOI re-deposit: what is queued (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let doi: typeof import("../../src/services/doi.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000e2", role: "superadmin" as const };
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    db = await getTestDb();
    doi = await import("../../src/services/doi.js");
    schema = await import("../../src/db/schema/index.js");
  });

  afterAll(async () => resetDb());
  afterEach(() => vi.restoreAllMocks());
  beforeEach(async () => {
    queued.length = 0;
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
    await grantRoles(admin.id, ["superadmin"]);
    const issues = await db
      .insert(schema.journalIssues)
      .values([
        // OJS issues keep the DOI OJS minted (a random suffix), from the backfill.
        { slug: "vol-30-no-1", sourceRef: "ojs:issue:30", volume: 30, number: 1, doi: "10.5555/kq7m2p", doiStatus: "stale", publishedAt: new Date("2019-01-15T00:00:00Z") },
        { slug: "vol-30-no-2", sourceRef: "ojs:issue:31", volume: 30, number: 2, doi: "10.5555/r8d4wn", doiStatus: "registered", publishedAt: new Date("2025-07-01T00:00:00Z") },
        { slug: "vol-31-no-1", sourceRef: "ojs:issue:32", volume: 31, number: 1, doi: null, doiStatus: null, publishedAt: new Date("2025-07-01T00:00:00Z") },
        { slug: "vol-37-no-1", sourceRef: "pipeline:37.1", volume: 37, number: 1, doi: "10.5555/ea.37.1", doiStatus: "error", publishedAt: new Date("2025-07-01T00:00:00Z") },
      ])
      .returning({ id: schema.journalIssues.id, slug: schema.journalIssues.slug });
    for (const i of issues) ids[i.slug] = i.id;
    const arts = await db
      .insert(schema.journalArticles)
      .values([
        { title: "Stale", slug: "stale-article", publishedAt: new Date("2025-07-01T00:00:00Z"), issueId: ids["vol-30-no-1"], doi: "10.5555/a1", doiStatus: "stale" },
        { title: "Registered", slug: "registered-article", publishedAt: new Date("2025-07-01T00:00:00Z"), issueId: ids["vol-30-no-2"], doi: "10.5555/a2", doiStatus: "registered" },
      ])
      .returning({ id: schema.journalArticles.id, slug: schema.journalArticles.slug });
    for (const a of arts) ids[a.slug] = a.id;
  });

  it("queues a stale issue's own DOI beside the articles', and not a registered issue or one with no DOI", async () => {
    expect(await doi.redepositAllStale(admin)).toEqual({ configured: true, queued: 3 });
    expect(queued).toEqual(
      expect.arrayContaining([{ articleId: ids["stale-article"] }, { issueId: ids["vol-30-no-1"] }, { issueId: ids["vol-37-no-1"] }]),
    );
    expect(queued).not.toContainEqual({ issueId: ids["vol-30-no-2"] }); // registered: its URL is current
    expect(queued).not.toContainEqual({ issueId: ids["vol-31-no-1"] }); // no DOI here: OJS holds it
    expect(queued).not.toContainEqual({ articleId: ids["registered-article"] });
  });

  it("at cut-over, marking first queues every article and issue DOI, and still not an issue without one", async () => {
    expect(await doi.markImportedDoisStale(admin)).toEqual({ articles: 1, issues: 1 });
    expect(await doi.redepositAllStale(admin)).toEqual({ configured: true, queued: 5 });
    expect(queued).toContainEqual({ issueId: ids["vol-30-no-2"] });
    expect(queued).toContainEqual({ articleId: ids["registered-article"] });
    expect(queued).not.toContainEqual({ issueId: ids["vol-31-no-1"] });
  });

  it("the queued job deposits an OJS issue's own DOI at its Harbour page, without minting a new one", async () => {
    const sent: { url: string; xml: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const file = (init?.body as FormData).get("mdFile") as Blob;
      sent.push({ url: String(url), xml: await file.text() });
      return new Response("received", { status: 200 });
    });

    await doi.runDoiDeposit({ issueId: ids["vol-30-no-1"]! }, admin.id);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("http://127.0.0.1:9/deposits");
    const xml = sent[0]!.xml;
    expect(xml).toContain("<doi>10.5555/kq7m2p</doi>");
    expect(xml).toMatch(/<resource>[^<]+\/journal\/issues\/vol-30-no-1<\/resource><\/doi_data>\s*<\/journal_issue>/);
    expect(xml).not.toContain("<journal_article");
    expect(xml).toContain("<year>2019</year>");
    const [row] = await db.select().from(schema.journalIssues).where(eq(schema.journalIssues.id, ids["vol-30-no-1"]!));
    expect(row!.doi).toBe("10.5555/kq7m2p");
    expect(row!.doiStatus).toBe("submitted");
    expect(row!.doiBatchId).toMatch(/^sea-issue-/);
  });
});
