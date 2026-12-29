import { afterEach, describe, expect, it, vi } from "vitest";

// The two buttons that start a long sweep, "Check now" on Broken links and
// "Retry all" on Addresses that could not be placed, are wired to ONE-RUN
// queues: created with the `exclusive` policy at start, the standard-policy
// queues they replace deleted, and a press that collapses answered as one.
// That pg-boss's policy really does the collapsing is
// tests/integration/one-run-queue.integration.test.ts; this pins the wiring,
// against a stand-in runner that records what it is asked.

const runner = vi.hoisted(() => ({
  calls: [] as { method: string; args: unknown[] }[],
  sendAnswer: "new-job" as string | null,
}));

vi.mock("pg-boss", () => ({
  PgBoss: class {
    constructor() {
      return new Proxy(this, {
        // `then` stays undefined so awaiting the runner does not treat it as a promise.
        get: (_target, method: string) =>
          method === "then"
            ? undefined
            : async (...args: unknown[]) => {
                runner.calls.push({ method, args });
                if (method === "send") return runner.sendAnswer;
                if (method === "findJobs") return [{ id: "old-job", state: "completed" }, { id: "running-job", state: "active" }];
                return undefined;
              },
      });
    }
  },
}));

const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

afterEach(() => {
  vi.unstubAllEnvs();
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  runner.calls.length = 0;
  runner.sendAnswer = "new-job";
  vi.resetModules();
});

/** The jobs module with its runner ON (it is off under vitest, silently). */
async function jobsWithRunner() {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("HARBOUR_JOBS", "");
  const jobs = await import("../../src/services/jobs.js");
  await jobs.ensureJobs();
  return jobs;
}

const called = (method: string) => runner.calls.filter((c) => c.method === method).map((c) => c.args);

describe("the missed-email notice queue", () => {
  it("keeps a failed notice long enough for the daily check to count it", async () => {
    await jobsWithRunner();
    const [, options] = called("createQueue").find(([name]) => name === "missed-email-notice")! as [string, { deleteAfterSeconds: number }];
    expect(options.deleteAfterSeconds).toBeGreaterThan(24 * 60 * 60);
  });
});

describe("the one-run queues", () => {
  it("are created exclusive at start, and the standard ones they replace are deleted", async () => {
    const jobs = await jobsWithRunner();
    expect(jobs.ONE_RUN_QUEUE).toEqual({ policy: "exclusive" });
    // With the bulk sends' long expiry: pg-boss's 15-minute default would
    // retry a long sweep alongside itself, then fail it.
    const longRun = { policy: "exclusive", expireInSeconds: 4 * 3600, heartbeatSeconds: 60 };
    expect(called("createQueue")).toContainEqual(["content-link-scan-exclusive", longRun]);
    expect(called("createQueue")).toContainEqual(["placement-retry-exclusive", longRun]);
    // And brought up to date where the queue already exists.
    expect(called("updateQueue")).toContainEqual(["content-link-scan-exclusive", { expireInSeconds: 4 * 3600, heartbeatSeconds: 60 }]);
    expect(called("updateQueue")).toContainEqual(["placement-retry-exclusive", { expireInSeconds: 4 * 3600, heartbeatSeconds: 60 }]);
    expect(called("deleteQueue")).toEqual([["content-link-scan"], ["placement-retry"]]);
    // The Sunday scan moved with its queue.
    expect(called("schedule")).toContainEqual(["content-link-scan-exclusive", "30 2 * * 0"]);
    expect(called("schedule").map(([name]) => name)).not.toContain("content-link-scan");
  });

  it("never retries a welcome-reminder run, which would claim more people into an outage", async () => {
    await jobsWithRunner();
    expect(called("updateQueue")).toContainEqual(["welcome-reminders", { retryLimit: 0 }]);
    // A run that gave up must end failed, not be retried into the same outage.
    expect(called("updateQueue")).toContainEqual(["renewal-reminders", { retryLimit: 0 }]);
    expect(called("updateQueue")).toContainEqual(["lapse-memberships", { retryLimit: 0 }]);
  });

  it("a press that queues says so", async () => {
    const jobs = await jobsWithRunner();
    expect(await jobs.enqueueContentLinkScan()).toBe(true);
    expect(await jobs.enqueuePlacementRetry()).toEqual({ jobId: "new-job", queued: true });
    expect(called("send").map(([name]) => name)).toEqual(["content-link-scan-exclusive", "placement-retry-exclusive"]);
  });

  it("a press that collapses says so, and hands back the run it joined", async () => {
    const jobs = await jobsWithRunner();
    runner.sendAnswer = null;
    expect(await jobs.enqueueContentLinkScan()).toBe(false);
    expect(await jobs.enqueuePlacementRetry()).toEqual({ jobId: "running-job", queued: false });
  });
});
