import { existsSync, readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

import { composeSite } from './scripts/lib/compose-site.mjs';

// The seed and a few fixtures read the site overlay's files from public/site/, which the
// overlay's compose step writes (scripts/lib/compose-site.mjs).
composeSite();

// The public repo's example configuration has every optional module off, and
// most of the suite exercises them, so the public cut writes this alongside it:
// the same configuration with the modules on, which every test then reads
// (a test that wants another mocks it). Only while src/site/config.ts is still
// the example: an installation's own configuration (in the composed tree, its
// own) is what its tests read. This repo has no such file.
const TEST_SITE_CONFIG = 'tests/site-config.modules-on.ts';
const sameFile = (a: string, b: string): boolean => existsSync(a) && existsSync(b) && readFileSync(a).equals(readFileSync(b));
const SITE_CONFIG_ALIAS = existsSync(TEST_SITE_CONFIG) && sameFile('src/site/config.ts', 'src/site/config.example.ts')
  ? [{ find: /^(?:\.\.?\/)+(?:src\/)?site\/config\.js$/, replacement: new URL(`./${TEST_SITE_CONFIG}`, import.meta.url).pathname }]
  : [];

const UNIT = ['tests/unit/**/*.test.{ts,tsx}'];
const INTEGRATION = ['tests/integration/**/*.test.ts'];
const EXCLUDE = ['tests/e2e/**', 'node_modules/**', 'dist/**'];

/**
 * The unit files that reach past their own temporary directory: the real
 * checkout's git and files, the gate lock and heavy slot's files, the worktree
 * pool, the machine's load board, a spawned script or browser. Each is fine on
 * its own and is not proven safe beside the others, so they run one at a time,
 * after the parallel ones (`unit-serial` below). A new unit file that does the
 * same joins this list.
 */
const UNIT_SERIAL = [
  'tests/unit/backup-*.test.ts',
  'tests/unit/builder-life.test.ts',
  'tests/unit/compose.test.ts',
  'tests/unit/e2e-dev-port-guard.test.ts',
  'tests/unit/gate-*.test.ts',
  'tests/unit/github-gate.test.ts',
  'tests/unit/handoff-ready.test.ts',
  'tests/unit/heavy-slot.test.ts',
  'tests/unit/launch-config.test.ts',
  'tests/unit/machine-*.test.ts',
  'tests/unit/migrations-immutability.test.ts',
  'tests/unit/pdf-determinism.test.ts',
  'tests/unit/pre-commit-hook.test.ts',
  'tests/unit/private-paths.test.ts',
  'tests/unit/public-pre-push.test.ts',
  'tests/unit/public-publish.test.ts',
  'tests/unit/verify-matches-ci.test.ts',
  'tests/unit/worktree-pool.test.ts',
  'tests/unit/worktree-storage-isolation.test.ts',
];

/** How many unit files run at once: the cores a machine's run queue lent this
 *  run (QUEUE_CORES), else 4, a share of a shared machine rather than every
 *  core. */
const MAX_UNIT_WORKERS = Math.max(0, Number.parseInt(process.env.QUEUE_CORES ?? '', 10) || 0) || 4;

/** What every project runs with. Spread into each one rather than inherited
 *  with `extends: true`, which CONCATENATES arrays: each project would include
 *  every other project's files as well as its own. */
const SHARED = {
  exclude: EXCLUDE,
  environment: 'node',
  globals: false,
  setupFiles: ['tests/setup.ts'],

  // 🛑 CHOSEN, NOT INHERITED. vitest's defaults (5 000 ms per test, 10 000 ms
  // per hook) are the wrong shape for a suite that runs SERIALLY (see
  // `fileParallelism` below), truncates between tests, and shares one Postgres
  // server with several sessions.
  //
  // The honest slow tail of a passing integration test is about 2 s, and the
  // same test's time varies up to ~4.4x between passing runs, so a routine
  // worst case is ~8.4 s: past the 5 000 ms default with nothing whatever
  // wrong. Measured per test, not per file: a file averages its stalls away and
  // a test does not.
  //
  // 🛑 AND THE THING THAT ACTUALLY FAILS IS NOT A SLOW TEST. It is a STALL: a
  // test that normally runs in a few hundred milliseconds, caught when the box
  // tightens. A stall lands on whichever test is running, so the headroom has to
  // cover an arbitrary test plus a stall, not the slow tail plus a percentage.
  // Giving the stalled test its own timeout is the wrong fix: it would assert
  // the test is slow, which it is not.
  //
  // 20 000 ms: ~2.4x the ~8.4 s routine worst case, ~10x the honest slow tail,
  // and room for a multi-second stall on top of any test in the suite. The
  // asymmetry decides the exact value: a genuinely hung test costs 15 s more,
  // once, inside a step the gate already allows 45 MINUTES
  // (scripts/dev/verify.ts, STEP_TIMEOUTS_MIN), while a spurious red costs a
  // re-gate and the gate's credibility: a session that has seen a spurious red
  // starts reading the next red as environmental too. Per-file overrides ABOVE
  // this still apply: content-links-fetch-policy keeps 30 s for two tests that
  // pump a 150 MB body and wait out a deliberately stalling server.
  testTimeout: 20_000,

  // Hooks get more than tests because a hook can contain the migrate.
  // `beforeEach(resetDb)` is trivial (milliseconds, because resetDb truncates
  // only the tables holding rows; tests/integration/helpers.ts). The budget is
  // for `beforeAll`'s getTestDb().
  //
  // 🛑 THAT IS ~170 ms COLD PER FILE, most of it importing src/db/client.js:
  // migrationsAreCurrent() skips `bun run db:migrate` whenever the ledger is
  // current, so only the first file on a brand-new database pays the migrate.
  // A per-file cost measured ONCE is measured on the file least like the
  // others; take a median over many files, or do not quote a figure.
  //
  // The budget is sized on the pathological branch: migrationsAreCurrent()
  // probes with `connect_timeout: 5`, so a saturated Postgres costs 5 000 ms
  // there and THEN falls through to `bun run db:migrate` (~0.6 s idle). 5 s + a
  // migrate + a cold client import, each stretched ~2x under load, is ~8.5 s
  // against a 10 000 ms default: DB hooks timing out at 10 s under fleet load.
  // 30 000 ms leaves that ~3.5x rather than 1.2x.
  hookTimeout: 30_000,

  // Integration tests share ONE throwaway Postgres per checkout and truncate
  // between tests; running test files in parallel workers makes those
  // truncates/inserts race (deadlocks, cross-file wipes), so files run serially.
  //
  // Parallel workers with per-worker databases were measured much slower and
  // reverted (CLAUDE.md, "Tried, measured, reverted"). One process in order is
  // also the stricter test.
  fileParallelism: false,

  // 🛑 CHOSEN, NOT INHERITED. It is vitest's default, written here so the
  // reason has somewhere to live.
  //
  // `isolate: false` makes every test FILE share one module registry and one
  // `process.env` instead of getting a fresh one. A/B interleaved, because the
  // box's load moves under any experiment:
  //
  //   INTEGRATION: half the CPU and NO WALL SAVING AT ALL. The suite is
  //     latency-bound, not CPU-bound: it waits on Postgres round trips and on
  //     the serialised process spawn, so handing back CPU buys nothing the gate
  //     can spend. It is also simply BROKEN: `vi.mock` leaks across files (a
  //     few dozen integration files mock a module, most of them `stripe`), and
  //     WHICH tests fail changes run to run.
  //
  //   UNIT: a real ~40% wall and ~64% CPU saving, because THIS suite is
  //     CPU-bound and its cost is re-importing the same module graph once per
  //     file.
  //
  // 🛑 SO THE UNIT PRIZE IS REAL AND IS NOT TAKEN, because the suite is not
  // clean enough to collect it, and a flaky gate costs more than the saving.
  // Shuffled runs (`--sequence.shuffle`) find order-dependent reds:
  //   1. an unrestored `process.env` write is poison wherever a module parses
  //      the variable AT MODULE LOAD (src/services/secret-box.ts parses
  //      TWO_FACTOR_KEY), so a later file importing it fails to COLLECT;
  //   2. `vi.stubEnv` / `vi.stubGlobal` in unit files with neither
  //      `unstubEnvs` nor `unstubGlobals` set: both default FALSE, so a stub
  //      outlives its file. Turning them on is not enough, and
  //      `restoreMocks: true` alongside them introduces a new failure
  //      (renewal-reminders-run), so it is not a config one-liner.
  // tests/unit/pre-commit-hook.test.ts fails under shuffle and passes alone in
  // both modes; its poisoner is not yet named. Taking the saving means finishing
  // this and proving it with shuffled runs, not one green.
  isolate: true,
};

export default defineConfig({
  test: {
    // Every run takes the heavy slot, unless a gate, CI or its worktree's own
    // place already covers it: tests/heavy-slot-global-setup.ts.
    // The fleet's heavy slot; the public repo has no such machinery, so no file.
    globalSetup: ['tests/heavy-slot-global-setup.ts'].filter((file) => existsSync(file)),
    reporters: ['default'],

    // 🛑 THREE PROJECTS, AND ONLY `unit` RUNS FILES SIDE BY SIDE. Each takes
    // SHARED above. `groupOrder` runs them one group after another, as one
    // serial run did: `unit`, then `unit-serial`, then `integration`.
    //
    // `unit` touches no database, so MAX_UNIT_WORKERS of its files run at once:
    // one after another, a unit file's own start-up (a fresh worker, its module
    // graph) is most of what the step costs. `unit-serial` is UNIT_SERIAL, one
    // at a time. `integration` keeps `fileParallelism: false` above, for the
    // reasons given there.
    projects: [
      { resolve: { alias: SITE_CONFIG_ALIAS }, test: { ...SHARED, name: 'unit', include: UNIT, exclude: [...EXCLUDE, ...UNIT_SERIAL], fileParallelism: true, maxWorkers: MAX_UNIT_WORKERS, sequence: { groupOrder: 0 } } },
      { resolve: { alias: SITE_CONFIG_ALIAS }, test: { ...SHARED, name: 'unit-serial', include: UNIT_SERIAL, sequence: { groupOrder: 1 } } },
      { resolve: { alias: SITE_CONFIG_ALIAS }, test: { ...SHARED, name: 'integration', include: INTEGRATION, sequence: { groupOrder: 2 } } },
    ],
  },
});
