#!/usr/bin/env bun
/**
 * EVERY DELIBERATELY SKIPPED E2E TEST IS DECLARED HERE, WITH A REASON.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * 🛑 PLAYWRIGHT EXITS 0 OVER A SKIP. A gate that read only the exit status
 * could not tell a spec that declined to run from one that ran and passed.
 * A data-conditional skip is the dangerous kind: a `.serial` group whose last
 * test submits a cycle, and whose head skips once a cycle is submitted, runs
 * in full once per database, and every later run skips half of it and still
 * exits 0, so each GREEN describes a suite that did not execute.
 *
 * ── WHAT IT DOES ────────────────────────────────────────────────────────────
 * `playwright.config.ts` writes a JSON report beside the HTML one, and
 * `bun run verify` runs this after the e2e step. Every DELIBERATE skip must be
 * declared below with a reason; anything else fails the gate, naming the test.
 *
 * 🛑 IT TELLS A DELIBERATE SKIP FROM A TEST THAT NEVER RAN, and the two need
 * different answers. As the real reporter writes them:
 *
 *   test.skip(...)                  expectedStatus "skipped", status "skipped",
 *                                   plus a `skip` annotation carrying the reason
 *   a `.serial` casualty            expectedStatus "passed",  status "skipped",
 *   (or maxFailures)                and NO annotation at all
 *
 * `stats.skipped` lumps them together, so it is not what this counts. The first
 * kind is a claim about the SUITE and is what the allow-list governs; the second
 * only happens when something already failed, so it is reported and left alone —
 * the failure above it is the thing to fix.
 *
 * ── WHY AN ALLOW-LIST RATHER THAN "ZERO SKIPS" ──────────────────────────────
 * Some skips are honest: `csp.spec.ts` needs the production build for its
 * script-src hashes, so a bare `bunx playwright test` against a dev server
 * cannot run them (they do NOT fire on the gate, which sets
 * HARBOUR_E2E_PROD_BUILD).
 *
 * A declared skip that has stopped firing is not an error — that is a spec
 * getting better — so it is printed and passed over. A skip nobody declared is
 * the failure this file exists for.
 */
import { readFileSync } from "node:fs";

import { e2eSummaryPath, shardCount, shardNumbers } from "./e2e-shards.js";

/** Where playwright.config.ts's json reporter writes when nothing is sharding —
 *  a CI runner, or a bare `bunx playwright test`. One derivation, used by both
 *  the config and this checker, so the two cannot drift apart in silence. */
export const E2E_SUMMARY_PATH = e2eSummaryPath(null);

export type DeclaredSkip = {
  /** The spec file, as the reporter names it: relative to `testDir`. */
  readonly file: string;
  /** The test's own title, exactly. */
  readonly title: string;
  /** Why this one is honest, in terms somebody who did not write it can check. */
  readonly why: string;
};

/**
 * 🛑 EVERY ENTRY IS A TEST THE GATE DOES NOT RUN, so each needs a reason that
 * survives being read by somebody looking for a hole. "Data-conditional" is not
 * a reason — the gate seeds a fresh e2e database every run
 * (scripts/lib/e2e-database.ts), so a spec that finds no data to work on is a
 * spec whose precondition the SEED does not arrange, and the answer is to
 * arrange it rather than to declare it here.
 */
export const ALLOWED_SKIPS: readonly DeclaredSkip[] = [
  {
    file: "csp.spec.ts",
    title: "the response CSP carries a strict, hashed script-src (no inline scripts)",
    why: "Astro computes script-src hashes at BUILD time, so this cannot run against `astro dev`. It does NOT fire on the gate or the release, both of which set HARBOUR_E2E_PROD_BUILD; it fires on a bare `bunx playwright test` against your own dev server, where the alternative is a permanent known failure that teaches you to skim past failures",
  },
  {
    file: "csp.spec.ts",
    title: "every inline script on a page is allowlisted by the CSP",
    why: "the same build-time script-src, asserted directly. Same reasoning, same two paths",
  },
  // 🛑 A SKIP THAT NAMES A REAL CONSTRAINT CAN STILL BE A HOLE. gate-env.ts
  // forbids the gate a STRIPE_SECRET_KEY, which binds the MAIN server and not
  // the payments one: that holds a fake key for exactly this, so a test that
  // needs payments live belongs in tests/e2e/payments/, not here. And a skip
  // conditioned on `process.env.STRIPE_SECRET_KEY` in the PLAYWRIGHT RUNNER's
  // process is conditioned on nothing, because no path sets it there. A
  // declaration is only as good as the alternative it rules out.
] as const;

type Annotation = { type?: string; description?: string };
type Result = { status?: string; annotations?: Annotation[] };
type Test = { expectedStatus?: string; status?: string; annotations?: Annotation[]; results?: Result[] };
type Spec = { title?: string; file?: string; line?: number; tests?: Test[] };
type Suite = { title?: string; specs?: Spec[]; suites?: Suite[] };
export type Report = { suites?: Suite[]; stats?: { expected?: number; skipped?: number; unexpected?: number; flaky?: number } };

export type SkippedTest = {
  readonly file: string;
  readonly line: number;
  readonly title: string;
  readonly reason: string;
  /** True when a `test.skip`/`fixme` decided it; false when it never ran because
   *  something ahead of it failed. */
  readonly deliberate: boolean;
};

const skipAnnotation = (test: Test): Annotation | undefined =>
  [...(test.annotations ?? []), ...(test.results ?? []).flatMap((r) => r.annotations ?? [])].find(
    (a) => a.type === "skip" || a.type === "fixme",
  );

/** Every skipped test in a Playwright JSON report, flattened out of the suite tree. */
export function skippedTests(report: Report): SkippedTest[] {
  const out: SkippedTest[] = [];
  const walk = (suites: Suite[]): void => {
    for (const suite of suites) {
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests ?? []) {
          const skipped = test.status === "skipped" || (test.results ?? []).some((r) => r.status === "skipped");
          if (!skipped) continue;
          const annotation = skipAnnotation(test);
          out.push({
            file: spec.file ?? "?",
            line: spec.line ?? 0,
            title: spec.title ?? "?",
            reason: annotation?.description ?? (annotation ? "no reason given" : "never ran — something ahead of it failed"),
            // 🛑 `expectedStatus` is the reliable half. A `.serial` casualty is
            // also "skipped" and carries no annotation, and calling that an
            // undeclared skip would turn every red run into two red steps.
            deliberate: test.expectedStatus === "skipped" || annotation !== undefined,
          });
        }
      }
      walk(suite.suites ?? []);
    }
  };
  walk(report.suites ?? []);
  return out;
}

/** A test the run is red for. `flaky` = it failed and then passed on a retry —
 *  never on the local gate, where `retries` is 0 (playwright.config.ts), but CI
 *  produces them and a spec that needs two goes is a carrier too. */
export type FailedTest = {
  readonly file: string;
  readonly line: number;
  readonly title: string;
  readonly flaky: boolean;
};

/**
 * Every test a Playwright JSON report says went red, flattened out of the suite
 * tree by the same walk `skippedTests` does.
 *
 * 🛑 WHY A RED RUN RECORDS THESE. `.harbour-verify-history.jsonl` has named the
 * failing STEP since it existed, and `e2e` is the step in 68 of the first 78 red
 * full gates — which says where to look and nothing about what to fix. Worse,
 * the evidence does not survive being asked for: Playwright clears each shard's
 * `tests/test-results` directory at the START of a run (conventions.md, "a
 * failing run's artefacts have a lifetime of one re-run"), so the screenshot and
 * the trace of the red are deleted by the re-run somebody opens them with. A
 * line in the ledger outlives that, and costs one file read on a run that has
 * already failed.
 *
 * `status` is the artefact's own vocabulary rather than a guess:
 * `'skipped' | 'expected' | 'unexpected' | 'flaky'` on `JSONReportTest`
 * (node_modules/playwright/types/testReporter.d.ts), and `spec.file` is already
 * the basename (`directory.spec.ts`), not the full path.
 */
export function failedTests(report: Report): FailedTest[] {
  const out: FailedTest[] = [];
  const walk = (suites: Suite[]): void => {
    for (const suite of suites) {
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests ?? []) {
          if (test.status !== "unexpected" && test.status !== "flaky") continue;
          out.push({ file: spec.file ?? "?", line: spec.line ?? 0, title: spec.title ?? "?", flaky: test.status === "flaky" });
        }
      }
      walk(suite.suites ?? []);
    }
  };
  walk(report.suites ?? []);
  return out;
}

/** One red spec, in the shape a reader greps for months later. */
export const describeFailure = (f: FailedTest): string => `${f.file}:${f.line} › ${f.title}${f.flaky ? " (flaky)" : ""}`;

const declared = (skip: SkippedTest): DeclaredSkip | undefined =>
  ALLOWED_SKIPS.find((a) => a.file === skip.file && a.title === skip.title);

/** The verdict on one report: which skips were not declared, and which
 *  declarations no longer fire. */
export function auditSkips(report: Report): {
  undeclared: SkippedTest[];
  neverRan: SkippedTest[];
  declaredAndFired: SkippedTest[];
  unusedDeclarations: DeclaredSkip[];
} {
  const all = skippedTests(report);
  const deliberate = all.filter((s) => s.deliberate);
  return {
    undeclared: deliberate.filter((s) => !declared(s)),
    neverRan: all.filter((s) => !s.deliberate),
    declaredAndFired: deliberate.filter((s) => declared(s)),
    unusedDeclarations: ALLOWED_SKIPS.filter((a) => !deliberate.some((s) => s.file === a.file && s.title === a.title)),
  };
}

/** One report out of several, so a sharded run is audited exactly as an
 *  unsharded one is. A skip is a claim about the SUITE, and which shard happened
 *  to hold the file is not part of that claim — csp.spec.ts's two declared skips
 *  fire in one shard and must not read as "did not fire" in the other two. */
export function mergeReports(reports: Report[]): Report {
  return { suites: reports.flatMap((r) => r.suites ?? []) };
}

// ── the CLI half: a step in `bun run verify` ─────────────────────────────────
if (import.meta.main) {
  // 🛑 EVERY SHARD'S REPORT, NAMED RATHER THAN GLOBBED. The gate says how many
  // shards it ran, in HARBOUR_E2E_SHARDS, so a shard whose report is missing
  // fails this step instead of being quietly left out of the audit — which is
  // the same "an instrument that cannot measure must not report nothing wrong"
  // rule as the missing-report refusal below, one level up. CI sets the variable
  // nowhere: each of its shards is its own runner auditing its own single report.
  const shards = shardCount(process.env);
  const paths = shards === null ? [E2E_SUMMARY_PATH] : shardNumbers().filter((s) => s <= shards).map((s) => e2eSummaryPath(s));

  const reports: Report[] = [];
  for (const path of paths) {
    try {
      reports.push(JSON.parse(readFileSync(path, "utf8")) as Report);
    } catch (err) {
      // 🛑 A MISSING REPORT IS A FAILURE, NOT A PASS. An instrument that reports
      // "nothing wrong" when it cannot measure is the failure this whole file
      // exists to end — and dropping the json reporter from playwright.config.ts
      // is a one-line edit that would otherwise make this step vacuous forever.
      console.error(`\n🛑 No e2e summary at ${path}: ${(err as Error).message}`);
      console.error(`\nplaywright.config.ts must keep its \`['json', { outputFile: … }]\` reporter — without it`);
      console.error(`this check cannot see a skipped test, which is exactly the hole it was added to close.\n`);
      process.exit(1);
    }
  }
  if (paths.length > 1) console.log(`Auditing ${paths.length} shard reports: ${paths.join(", ")}`);

  const { undeclared, neverRan, declaredAndFired, unusedDeclarations } = auditSkips(mergeReports(reports));

  for (const skip of declaredAndFired) {
    console.log(`  declared skip: ${skip.file} › ${skip.title}`);
  }
  for (const gone of unusedDeclarations) {
    // Not a failure: a skip that has stopped firing is a spec that got better.
    console.log(`  declared skip did not fire (fine): ${gone.file} › ${gone.title}`);
  }
  if (neverRan.length > 0) {
    console.log(`\n  ${neverRan.length} test(s) never ran because something ahead of them failed:`);
    for (const skip of neverRan) console.log(`    ${skip.file}:${skip.line} › ${skip.title}`);
    console.log(`  Fix the failure above; these are its casualties, not a finding of their own.`);
  }

  if (undeclared.length === 0) {
    console.log(`\nNo undeclared skips. ${declaredAndFired.length} declared, ${neverRan.length} never ran.`);
    process.exit(0);
  }

  console.log(`\n${"═".repeat(62)}`);
  console.log(`  ${undeclared.length} test(s) SKIPPED THEMSELVES and nothing declared them.`);
  console.log(`${"═".repeat(62)}\n`);
  for (const skip of undeclared) {
    console.log(`  ${skip.file}:${skip.line}`);
    console.log(`    ${skip.title}`);
    console.log(`    reason given: ${skip.reason}\n`);
  }
  console.log(`A skipped test exits 0 and reads in the verdict exactly like a passing one — which is how`);
  console.log(`three UKCP renewal tests went unrun on every gate a worktree ever ran after its first.\n`);
  console.log(`The gate now seeds a FRESH e2e database every run (scripts/lib/e2e-database.ts), so "there`);
  console.log(`is no such row in this dataset" is a claim about the SEED. Two answers, in order:\n`);
  console.log(`  1. Arrange the precondition at the START of the spec, through the API, and assert the`);
  console.log(`     read-back — tests/e2e/CLAUDE.md's house rule and ensureListed() in _auth.ts.`);
  console.log(`  2. If the skip is genuinely honest — it needs something the gate must NOT have — declare`);
  console.log(`     it in ALLOWED_SKIPS in scripts/lib/e2e-skips.ts with a reason somebody can check.\n`);
  process.exit(1);
}
