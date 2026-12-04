import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 PUBLISHING AN ISSUE IS THE LAST THING THE SOCIETY CANNOT DO WITHOUT A
// DEVELOPER, so this row is the state of record for a build that runs in
// another container entirely. Two things are worth testing against a real
// database rather than a mock: the ONE-AT-A-TIME rule, which protects a
// registry that a second build would race on, and that the log ACCUMULATES,
// because the interesting failure is usually explained by an earlier stage.
//
// Driven through the service, which is where the invariants live — the REST
// layer only validates and serialises.
describe.skipIf(!hasDb)("publishing an issue: the build record (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/journal-issue-build.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const journalAdmin = { id: undefined, role: "journal_admin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/journal-issue-build.js");
    schema = await import("../../src/db/schema/index.js");
  });

  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
  });

  const anIssue = async () =>
    (
      await db
        .insert(schema.journalIssues)
        .values({ volume: 37, number: 2, title: "Vol 37 No 2", slug: "37-2", publishedAt: new Date() })
        .returning()
    )[0]!;

  it("lets the journal admin start one", async () => {
    const build = await svc.startIssueBuild(journalAdmin, { sourceFilename: "37.2.pdf" });
    expect(build.status).toBe("uploaded");
    expect(build.sourceFilename).toBe("37.2.pdf");
  });

  it("refuses something that is not a PDF", async () => {
    await expect(svc.startIssueBuild(journalAdmin, { sourceFilename: "37.2.docx" })).rejects.toThrow(/PDF/i);
  });

  it("refuses a second build while one is in progress, and names the one in progress", async () => {
    const first = await svc.startIssueBuild(journalAdmin, { sourceFilename: "37.2.pdf" });
    await svc.recordStageResult(first.id, "derive", { ok: true, log: "read the cover", volume: "37.2" });
    const second = svc.startIssueBuild(journalAdmin, { sourceFilename: "38.1.pdf" });
    await expect(second).rejects.toThrow(/being published/i);
    await expect(second).rejects.toThrow(/37\.2/);
  });

  it("a failed stage marks the build failed, keeps the reason, and keeps the earlier stages' log", async () => {
    // The interesting failure is usually explained by an earlier stage.
    const build = await svc.startIssueBuild(journalAdmin, { sourceFilename: "37.2.pdf" });
    await svc.recordStageResult(build.id, "derive", { ok: true, log: "16 articles found", volume: "37.2" });
    await svc.recordStageResult(build.id, "extract", { ok: false, log: "pipe1d: audit failed", error: "extraction failed" });
    const after = await svc.getIssueBuild(journalAdmin, build.id);
    expect(after.status).toBe("failed");
    expect(after.error).toMatch(/extraction failed/);
    expect(after.log).toContain("16 articles found");
    expect(after.log).toContain("pipe1d: audit failed");
  });

  it("derive leaves the build waiting for a person, not building on", async () => {
    // The office must confirm the table of contents and add the book reviews
    // before anything is split.
    const build = await svc.startIssueBuild(journalAdmin, { sourceFilename: "37.2.pdf" });
    await svc.recordStageResult(build.id, "derive", { ok: true, log: "ok", volume: "37.2" });
    expect((await svc.getIssueBuild(journalAdmin, build.id)).status).toBe("awaiting_review");
  });

  it("publishing links the build to its issue, records it, and frees the slot", async () => {
    const build = await svc.startIssueBuild(journalAdmin, { sourceFilename: "37.2.pdf" });
    await svc.recordStageResult(build.id, "derive", { ok: true, log: "ok", volume: "37.2" });
    const issue = await anIssue();
    const published = await svc.markPublished(journalAdmin, build.id, issue.id);
    expect(published.status).toBe("published");
    expect(published.publishedIssueId).toBe(issue.id);
    expect(published.publishedAt).toBeTruthy();

    const lines = await db.select().from(schema.auditLog);
    expect(lines.find((l) => l.action === "journal.issue.build.publish")?.subjectLabel).toBe("37.2");

    const next = await svc.startIssueBuild(journalAdmin, { sourceFilename: "38.1.pdf" });
    expect(next.sourceFilename).toBe("38.1.pdf");
  });

  it("a discarded build frees the slot and is not handed back as the latest", async () => {
    const build = await svc.startIssueBuild(journalAdmin, { sourceFilename: "37.2.pdf" });
    await svc.discardIssueBuild(journalAdmin, build.id);
    // The wizard reopens the latest build, so a discarded one coming back would
    // leave the screen with no way out.
    expect(await svc.latestIssueBuild(journalAdmin)).toBeNull();
    const next = await svc.startIssueBuild(journalAdmin, { sourceFilename: "38.1.pdf" });
    expect(next.sourceFilename).toBe("38.1.pdf");
  });

  it("expiry sweeps a finished build's directory and leaves one in progress alone", async () => {
    const start = new Date("2026-08-01T00:00:00Z");
    const done = await svc.startIssueBuild(journalAdmin, { sourceFilename: "37.2.pdf" }, start);
    await svc.markPublished(journalAdmin, done.id, (await anIssue()).id, start);
    const inProgress = await svc.startIssueBuild(journalAdmin, { sourceFilename: "38.1.pdf" }, start);

    const later = new Date(start.getTime() + (svc.BUILD_TTL_DAYS + 1) * 24 * 60 * 60 * 1000);
    const expired = (await svc.expiredIssueBuilds(later)).map((b) => b.id);
    expect(expired).toContain(done.id);
    // 🛑 Deleting the working directory of a build somebody is still in the
    // middle of would lose the issue.
    expect(expired).not.toContain(inProgress.id);
  });

  // The reconciler in GET /api/journal/issue-builds/[id] decides which stage
  // results are new by comparing the pipeline's `finishedAt` against the build's
  // `updatedAt`. That makes `updatedAt` a watermark, and only a FINISH may move it.
  it("markBuilding does not advance updatedAt, so a result that finished first is still new", async () => {
    const build = await svc.startIssueBuild(journalAdmin, { sourceFilename: "37.2.pdf" });
    const before = (await svc.getIssueBuild(journalAdmin, build.id)).updatedAt;

    // A stage finishes at this instant...
    const finishedAt = new Date();
    await new Promise((r) => setTimeout(r, 5));
    // ...and the next one is started, which must not move the watermark past it.
    await svc.markBuilding(build.id, "split");

    const after = await svc.getIssueBuild(journalAdmin, build.id);
    expect(after.status).toBe("building");
    expect(after.stage).toBe("split");
    // 🛑 Had markBuilding stamped updatedAt, this result would be silently
    // dropped and the build would never reach the review gate.
    expect(finishedAt.getTime()).toBeGreaterThan(after.updatedAt.getTime());
    expect(after.updatedAt.getTime()).toBe(before.getTime());
  });
});
