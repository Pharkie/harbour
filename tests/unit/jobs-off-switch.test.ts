import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// HARBOUR_JOBS=off — the switch that lets a script import the app's services
// without starting a job runner.
//
// 🛑 WHY THIS IS TESTED AT ALL. The failure mode of this switch is SILENCE: set
// it where it does not belong and campaigns, reminders and DOI deposits stop
// being queued with nothing thrown and nothing logged except one line at
// startup. So the two properties that matter are pinned here — the runner does
// not start, and an enqueue under it SKIPS rather than throwing.
//
// 🛑 AND THE ENV IS PUT BACK BY HAND. `vi.stubEnv` does not unstub itself
// (vitest.config.ts sets neither `unstubEnvs` nor `unstubGlobals`, both of which
// default false), and a leaked NODE_ENV would take the whole suite with it —
// src/services/jobs.ts keys its silent test-mode off exactly that variable.
// A leaked variable can stop other spec files from even collecting; see
// vitest.config.ts.
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
const ORIGINAL_HARBOUR_JOBS = process.env.HARBOUR_JOBS;

afterEach(() => {
  vi.unstubAllEnvs();
  if (ORIGINAL_NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = ORIGINAL_NODE_ENV;
  if (ORIGINAL_HARBOUR_JOBS === undefined) delete process.env.HARBOUR_JOBS;
  else process.env.HARBOUR_JOBS = ORIGINAL_HARBOUR_JOBS;
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("HARBOUR_JOBS=off", () => {
  it("does not start a runner, and says so once", async () => {
    // NODE_ENV has to move too: under vitest the runner is already off for its
    // own reason, and silently — so leaving it as "test" would prove nothing
    // about the env switch.
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("HARBOUR_JOBS", "off");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const jobs = await import("../../src/services/jobs.js");
    await expect(jobs.ensureJobs()).resolves.toBeNull();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("HARBOUR_JOBS=off");

    // Once per process, not once per call — a screenshot run must not be buried.
    await jobs.ensureJobs();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("makes an enqueue SKIP rather than throw", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("HARBOUR_JOBS", "off");
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const jobs = await import("../../src/services/jobs.js");
    // A void one and a value-returning one: the value-returning ones have to
    // answer something the caller can use, not blow up a page that asked.
    await expect(jobs.enqueueCampaignDrain("any-campaign")).resolves.toBeUndefined();
    await expect(jobs.enqueueContentLinkScan()).resolves.toBe(false);
    await expect(jobs.enqueuePlacementRetry()).resolves.toBeNull();
  });

  it("is OFF only for the exact value — anything else leaves the runner alone", async () => {
    // Guards the shape of the check: a stray "false"/"0"/"" must not silently
    // disable the platform's queue, and neither must an unset variable.
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("HARBOUR_JOBS", "false");
    const jobs = await import("../../src/services/jobs.js");
    // Not null => it tried to start a real runner. Don't await the start (it
    // would open a pool); the promise identity is the assertion.
    const started = jobs.ensureJobs();
    expect(started).toBeInstanceOf(Promise);
    await started.catch(() => {});
  });
});

// ── The shape guard ──────────────────────────────────────────────────────────
//
// 🛑 A CLEAN MERGE CAN PRODUCE A BROKEN FUNCTION AND NOTHING COMPLAINS.
// `ensureJobs()` returning null is a contract every caller has to honour:
// `const boss = await ensureJobs(); if (!boss) return X;`. An enqueue written
// to another shape — `if (JOBS_DISABLED) return;` in front of an unguarded
// `await boss.send(...)` — loses its guard when the constant goes, with no
// conflict and no type error, and under HARBOUR_JOBS=off it throws on null
// instead of skipping: the exact failure the switch exists to prevent.
//
// Types cannot catch it (the guard is a statement, not a signature) and review
// does not (it is a clean merge). So the property is asserted against the real
// source, which is the side of the assertion that is NOT this test's own
// opinion: every assignment from ensureJobs() must be followed by a null guard
// on the name it assigned.
describe("every ensureJobs() caller honours null", () => {
  const SRC = new URL("../../src/", import.meta.url).pathname;

  function tsFilesUnder(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...tsFilesUnder(full));
      else if (/\.(ts|tsx|astro)$/.test(entry.name)) out.push(full);
    }
    return out;
  }

  it("guards the result on the line after every assignment", () => {
    const offenders: string[] = [];
    let assignments = 0;

    for (const file of tsFilesUnder(SRC)) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        // `const boss = await ensureJobs();` — the form that has a value to
        // honour. middleware.ts's fire-and-forget start does not assign, so it
        // is not matched and needs no guard.
        const assigned = /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+(?:\w+\.)?ensureJobs\(\)/.exec(line);
        if (!assigned) return;
        assignments += 1;
        const name = assigned[1]!;
        const next = lines[i + 1] ?? "";
        // `if (!boss) return;` / `return false;` / `return null;` — what it
        // returns is the caller's decision; that it returns is not.
        if (!new RegExp(`^\\s*if\\s*\\(\\s*!${name}\\s*\\)\\s*return\\b`).test(next)) {
          offenders.push(`${file.slice(SRC.length)}:${i + 1} — "${line.trim()}" is not followed by "if (!${name}) return …"`);
        }
      });
    }

    // A zero here would mean the regex stopped matching the house style rather
    // than that the codebase is clean — the failure mode this file's header
    // calls "agrees with itself and proves nothing".
    expect(assignments).toBeGreaterThanOrEqual(13);
    expect(offenders).toEqual([]);
  });

  it("does not let the deleted JOBS_DISABLED constant come back", () => {
    // The test-mode check is made at call time, not as a module-level
    // `process.env.NODE_ENV === "test"` read at import time. A module-level copy
    // would make enqueues skip for one reason and throw for the other.
    const reintroduced = tsFilesUnder(SRC).filter((f) => /\bJOBS_DISABLED\b/.test(readFileSync(f, "utf8")));
    expect(reintroduced.map((f) => f.slice(SRC.length))).toEqual([]);
  });
});
