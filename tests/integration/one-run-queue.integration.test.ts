import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TEST_DATABASE_URL, testDbAvailable } from "./helpers.js";

// "Check now" on Broken links and "Retry all" on Addresses that could not be
// placed: a second press while the first run is queued or running must not
// queue another run.
//
// Needs a real pg-boss, because what does the collapsing is pg-boss's own
// unique index for the `exclusive` policy, and a mock would only repeat what
// this file believes about it. The runner is off under vitest
// (services/jobs.ts), so this starts its own, in a schema of its own, and
// drives `sendOneRun` (what both buttons call) against it. The STANDARD queue
// case is the bug as it was: every queue was standard, and the `singletonKey`
// the presses carried collapsed nothing.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a one-run queue (integration)", () => {
  const schema = `pgboss_one_run_${process.pid}`;
  let boss: PgBoss;
  let jobs: typeof import("../../src/services/jobs.js");

  beforeAll(async () => {
    jobs = await import("../../src/services/jobs.js");
    boss = new PgBoss({ connectionString: TEST_DATABASE_URL, schema, max: 2, supervise: false, schedule: false });
    boss.on("error", (err: unknown) => console.error("[pg-boss test]", err));
    await boss.start();
  }, 60_000);

  afterAll(async () => {
    await boss?.stop({ graceful: false, close: true });
    const postgres = (await import("postgres")).default;
    const sql = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
    try {
      await sql.unsafe(`drop schema if exists ${schema} cascade`);
    } finally {
      await sql.end();
    }
  });

  it("collapses a second press while the run is queued, and while it runs; a press after it finishes queues again", async () => {
    await boss.createQueue("one-run-test", jobs.ONE_RUN_QUEUE);
    const press = () => jobs.sendOneRun(boss, "one-run-test", { retryLimit: 1 });

    const first = await press();
    expect(first.queued).toBe(true);
    expect(first.jobId).toEqual(expect.any(String));
    expect(await press(), "queued: the second press joins the first").toEqual({ jobId: first.jobId, queued: false });

    const [running] = await boss.fetch("one-run-test");
    expect(running?.id).toBe(first.jobId);
    expect(await press(), "running: still the first").toEqual({ jobId: first.jobId, queued: false });
    expect(await boss.findJobs("one-run-test")).toHaveLength(1);

    await boss.complete("one-run-test", first.jobId!);
    const next = await press();
    expect(next.queued, "finished: a new press is a new run").toBe(true);
    expect(next.jobId).not.toBe(first.jobId);
  });

  it("a standard queue collapses nothing, which is why these two are not standard", async () => {
    await boss.createQueue("standard-test");
    const press = () => jobs.sendOneRun(boss, "standard-test", { retryLimit: 1 });
    expect((await press()).queued).toBe(true);
    expect((await press()).queued).toBe(true);
    expect(await boss.findJobs("standard-test")).toHaveLength(2);
  });
});
