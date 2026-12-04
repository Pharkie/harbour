/**
 * THE LOCAL GATE RUNS THE BROWSER SUITE THE WAY THE RELEASE DOES: THREE SHARDS.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * The gate runs the browser suite the way `.github/workflows/ci.yml`'s
 * `e2e-shard` matrix does, split three ways, rather than as ONE Playwright
 * process in one order, which would be most of the gate's wall clock. The
 * single-order run is stricter than CI in one narrow way and that is given up
 * deliberately; docs/conventions.md has it, under sharding.
 *
 * ── WHAT A SHARD NEEDS THAT A RUNNER GETS FOR FREE ──────────────────────────
 * ci.yml's matrix gives each shard a whole machine: its own Postgres service,
 * its own filesystem, its own ports, its own `tests/test-results`. One laptop
 * has one of each, so everything a shard writes to has to be derived per shard
 * before three of them start at once. This module is that derivation, in one
 * place, because five callers have to agree on it:
 *
 *   scripts/dev/e2e-shards.ts     spawns the shards, with the env below
 *   scripts/dev/e2e-db.ts         builds each shard's database and uploads dir
 *   scripts/dev/verify.ts         refuses to start while any shard port is busy
 *   playwright.config.ts          per-shard report and artefact directories
 *   tests/e2e/_global-setup.ts    accepts a shard's port as this checkout's
 *
 * 🛑 CI SETS NEITHER VARIABLE AND MUST NOT. Every function here answers
 * "unsharded" when `HARBOUR_E2E_SHARD` is absent, so a runner keeps the exact
 * paths and ports, which is what lets ci.yml upload
 * `tests/test-results/e2e-summary.json` and `bun scripts/lib/e2e-skips.ts`
 * read it. The sharding CI does is one file list per runner (specsForShard); the
 * sharding this describes is three runners' worth of arrangements on one box.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

/** The memory facts `shardPlan` reads: the shape of machine-health.ts's
 *  MemoryReading, spelled here so this file stands alone (the public repo's
 *  Playwright config imports it, and has no machine-health). */
type MemoryReading = {
  readonly pressure: number | null;
  readonly available: number | null;
  readonly compressor: number | null;
  readonly swapUsed: number | null;
  readonly swapRate: number | null;
};

/** How many shards the browser suite is split into — the same number as
 *  ci.yml's `matrix.shard: [1, 2, 3]`. `tests/unit/verify-matches-ci.test.ts`
 *  reads both and fails if they disagree, because a gate that ran two shards
 *  against a release that runs three would split the files differently and
 *  neither side would be testing the other's arrangement. */
export const E2E_SHARDS = 3;

/** Which shard a process is, 1..E2E_SHARDS:
 *  set by the orchestrator on each child. */
export const SHARD_ENV = "HARBOUR_E2E_SHARD";

/** How many shards the phase has, set by the gate on the steps that have to
 *  collect from all of them. Separate from SHARD_ENV because the skip audit is
 *  not a shard — it reads every shard's report and is none of them. */
export const SHARDS_ENV = "HARBOUR_E2E_SHARDS";

/**
 * 🛑 THE OFFSETS ARE NOT ARBITRARY, AND `+2` WOULD BE WRONG.
 *
 * `scripts/dev/worktree-db.ts` hands each checkout a PAIR of ports —
 * `PORT_BASE + bucket * 2` and the next one, out of 4400-4798 — so `DEV_PORT + 2`
 * is THE NEXT WORKTREE'S dev server. A shard there would bind another session's
 * port when it happened to be free and fail to bind when it was not, and the
 * failure would read as a broken gate rather than as a collision. It is the same
 * trap `tests/e2e/_stripe-stub-url.ts` avoided with its `+10000`.
 *
 * So each shard takes a whole BASE of its own, far outside the allocated range,
 * and its three servers derive from that base exactly as they always have:
 * main at `base`, payments at `base + 1`, the Stripe stub at `base + 10000`.
 * Nothing in playwright.config.ts or _stripe-stub-url.ts had to change: the
 * orchestrator sets `DEV_PORT` to the shard's base and every existing derivation
 * follows it.
 *
 * The nine offsets that produces are {0, 1, 10000, 15000, 15001, 25000, 30000,
 * 30001, 40000} — pairwise distinct, so two shards cannot collide. Two
 * WORKTREES cannot collide either: their bases differ by an even number between
 * 2 and 398, and no two offsets here differ by anything in that range (the
 * closest are 1, which an even difference can never match, and 4999).
 *
 * And the top of the range stays below the ephemeral ports the OS hands out for
 * outbound connections: 4798 + 40000 = 44798, against a
 * `net.inet.ip.portrange.first` of 49152 on this machine (read, not remembered).
 */
const SHARD_PORT_OFFSET: readonly number[] = [0, 15_000, 30_000];

/** How far past a shard's base its Stripe stub sits. Stated here so the
 *  collision arithmetic above can be checked against one number; the stub
 *  itself derives it from DEV_PORT in tests/e2e/_stripe-stub-url.ts, which is
 *  what a bare `bunx playwright test` uses too. */
const STUB_PORT_OFFSET = 10_000;

/** Shards, 1-based, as the orchestrator and `verify --shard=N` count them. */
export const shardNumbers = (): number[] => Array.from({ length: E2E_SHARDS }, (_, i) => i + 1);

function assertShard(shard: number): void {
  if (!Number.isInteger(shard) || shard < 1 || shard > E2E_SHARDS) {
    throw new Error(`shard ${shard} is not one of 1..${E2E_SHARDS}`);
  }
}

/** The DEV_PORT a shard runs on: this checkout's own for shard 1, so the
 *  commonest path is unchanged and a single-shard run is the run it always was. */
export function shardPort(devPort: number, shard: number): number {
  assertShard(shard);
  return devPort + SHARD_PORT_OFFSET[shard - 1]!;
}

/** Every port ONE shard occupies: the previewed production build, the payments
 *  dev server beside it, and the Stripe stub. All three are started by
 *  playwright.config.ts's `webServer` array. */
export function shardPorts(devPort: number, shard: number): number[] {
  const base = shardPort(devPort, shard);
  return [base, base + 1, base + STUB_PORT_OFFSET];
}

/** Every port the sharded phase occupies — what `bun run verify` checks is free
 *  before it spends a minute, and what the orchestrator checks again before it
 *  spawns anything. Nine of them. */
export function allShardPorts(devPort: number): number[] {
  return shardNumbers().flatMap((shard) => shardPorts(devPort, shard));
}

/** The base port of each shard: the only ports a run's `baseURL` may legitimately
 *  name. `foreignPort()` in tests/e2e/_global-setup.ts compares against this set
 *  rather than against DEV_PORT alone, so shards 2 and 3 are not refused as
 *  "another checkout's port" — while another checkout's port still is. */
export function shardBasePorts(devPort: number): number[] {
  return shardNumbers().map((shard) => shardPort(devPort, shard));
}

/** What this process's shard is, or null when nothing is sharding — a runner, a
 *  bare `bunx playwright test`, or a gate run with sharding switched off. */
export function currentShard(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env[SHARD_ENV];
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= E2E_SHARDS ? n : null;
}

/** How many shards a collecting step should expect, or null when unsharded. */
export function shardCount(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env[SHARDS_ENV];
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

/** The suffix every per-shard artefact carries, and "" when unsharded — which is
 *  what keeps CI's paths, and ci.yml's upload globs, exactly as they were. */
export function shardSuffix(shard: number | null): string {
  return shard === null ? "" : `-s${shard}`;
}

/** Playwright's `outputDir` — cleared at the START of a run, which is precisely
 *  why three concurrent shards cannot share one: the second to start would
 *  delete the first's traces and screenshots mid-run. */
export function e2eResultsDir(shard: number | null): string {
  return `tests/test-results${shardSuffix(shard)}`;
}

/** Where the HTML report goes. Per shard for the same reason. */
export function e2eReportDir(shard: number | null): string {
  return `tests/playwright-report${shardSuffix(shard)}`;
}

/** Where the JSON report the skip audit reads goes. One file per shard; the
 *  audit merges all of them (scripts/lib/e2e-skips.ts). Written at the END of a
 *  run, which is why it survives the clearing of the directory it sits in. */
export function e2eSummaryPath(shard: number | null): string {
  return `${e2eResultsDir(shard)}/e2e-summary.json`;
}

/** A shard's whole console output, kept because three interleaved streams scroll
 *  past. 🛑 BESIDE the results directory rather than inside it: Playwright
 *  DELETES `outputDir` at the start of a run, which took the first version of
 *  this file out from under three green shards. */
export function shardLogPath(shard: number): string {
  return `${e2eResultsDir(shard)}.log`;
}

/** What the shared Postgres was doing while the phase ran (scripts/lib/
 *  pg-evidence.ts). One file for the phase, not one per shard: the container is
 *  shared by all three and by every other session on the machine, so a per-shard
 *  number would be three readings of the same thing. Beside the per-shard logs,
 *  and outside `outputDir` for the same reason they are — Playwright deletes
 *  that directory at the start of a run. */
export function pgEvidencePath(): string {
  return `${e2eResultsDir(null)}.postgres.txt`;
}

/** How the phase ran, written by scripts/dev/e2e-shards.ts and read back by
 *  scripts/dev/verify.ts into the gate's history line. Beside the per-shard
 *  logs, outside `outputDir`, for the reason they are. */
export function shardPlanPath(): string {
  return `${e2eResultsDir(null)}.plan.json`;
}

/**
 * THE BUILD A SHARD SERVES — and it is not one build for all three.
 *
 * 🛑 `PUBLIC_BASE_URL` IS BAKED INTO THE CLIENT BUNDLE, so a build belongs to
 * the port it was built for. `src/lib/env.ts`'s `env()` reads `process.env`
 * first and falls back to Vite's `import.meta.env` — and in a CLIENT island
 * `process` is undefined, so the baked value is the only one there is.
 * `src/admin/Shell.tsx` builds the admin header's "View site ↗" link out of
 * `baseUrl()`, and `src/admin/ArticleDetail.tsx` does the same.
 *
 * So a shard on another port serving shard 1's build would have its "View
 * site" link pointing at shard 1's server.
 *
 * CI never meets this: its three shards are three runners, each on 4321, each
 * with `PUBLIC_BASE_URL: http://localhost:4321`. So the fix is to give a shard
 * what a runner has — a build of its own, with its own base URL. Shard 1 needs
 * none: it runs on the checkout's own DEV_PORT, which is exactly what `.env`
 * already baked into `dist/`.
 */
export function shardOutDir(shard: number | null): string {
  return shard === null || shard === 1 ? "dist" : `dist${shardSuffix(shard)}`;
}

/** The origin a shard's build must be baked with, and the one it is served on.
 *  One derivation, so `PUBLIC_BASE_URL` and the port cannot drift apart. */
export function shardBaseUrl(devPort: number, shard: number): string {
  return `http://localhost:${shardPort(devPort, shard)}`;
}

/** A shard's database, derived from the unsharded e2e one so all four names —
 *  dev, test, e2e, and now e2e-shard — stay tied to the one sha1-of-the-path id
 *  that `scripts/dev/worktree-db.ts`, `tests/integration/helpers.ts` and
 *  `scripts/dev/clean-test-dbs.ts` already agree on. `harbour_e2e_<id>` →
 *  `harbour_e2e_<id>_s2`, which `isE2eDatabase()` still recognises as droppable. */
export function shardDatabaseUrl(e2eUrl: string, shard: number): string {
  assertShard(shard);
  const url = new URL(e2eUrl);
  const name = url.pathname.slice(1);
  if (!name) throw new Error(`no database to derive a shard database from: ${e2eUrl}`);
  url.pathname = `/${name}_s${shard}`;
  return url.toString();
}

/**
 * A shard's uploads directory.
 *
 * 🛑 NOT THE SESSION'S DEV UPLOADS DIRECTORY. The suite uploads and deletes
 * real files, and `db:seed` rewrites the site files into this directory every
 * time it runs, so three concurrent seeds would be three writers on one set of
 * paths. A shared uploads directory also causes e2e failures and a large
 * slowdown (the STORAGE_DIR entry in scripts/lib/gate-env.ts).
 *
 * Beside the checkout's own rather than inside it, so the `.dev-uploads-`
 * wildcard in `.gitignore` already covers it and
 * `bun run test:db:clean --mine --drop` sweeps it with the rest.
 *
 * 🛑 AND IT REFUSES TO APPLY ITS OWN SUFFIX TWICE, the way `e2eDatabaseUrl()`
 * refuses to derive an e2e database from an e2e database. The doubling is a
 * real state, not a hypothetical, and a doubled name
 * (`.dev-uploads-<id>-e2e-s1-e2e-s1`) falls outside the
 * `.dev-uploads-<id>-e2e-s<n>` pattern the sweep matches. Two callers derive
 * this: `scripts/dev/e2e-shards.ts` puts the
 * result in each shard's child environment as STORAGE_DIR, and
 * `scripts/dev/e2e-db.ts` reads STORAGE_DIR and derives it again — so a
 * STORAGE_DIR exported from a shard's environment, or copied out of the
 * orchestrator's by-hand hint, doubles it. Throwing names the mistake where it
 * happens; silence leaves a gigabyte nobody can account for.
 */
export function shardStorageDir(storageDir: string, shard: number): string {
  assertShard(shard);
  const base = storageDir.replace(/\/+$/, "");
  if (/-e2e-s[1-9]$/.test(base)) {
    throw new Error(
      `${base} is already a per-shard uploads directory, so this would make ` +
        `${base}-e2e-s${shard}. Something has applied shardStorageDir twice — STORAGE_DIR must be the ` +
        `checkout's own directory (the one in .env), and each shard derives its own from that, once.`,
    );
  }
  return `${base}-e2e-s${shard}`;
}

/** `HARBOUR_E2E_AT_ONCE=1|2|3` runs that many shards at a time whatever the
 *  reading says; unset, the reading decides (shardPlan). */
export const AT_ONCE_ENV = "HARBOUR_E2E_AT_ONCE";

/**
 * 🛑 THE MEMORY THE SHARDS TAKE, MEASURED. Three at once peak at 4.7 to 5.0 GB
 * of footprint, 4 GB of it within 20 seconds of the phase starting (14 Oct).
 *
 * Two at once start from 2.75 GB available because that is where they were
 * proved (19 Oct): green at 2.8 to 3.1 GB available, with no more tests over 10 s
 * than one after another, and no more swapping than three at once. Shard 1 runs
 * about twice as long as either of the others, so two lanes finish when shard 1
 * does: 188 to 212 s, against 192 s for three lanes and 306 to 330 s for one.
 * docs/conventions.md, "Sharding", has the readings.
 */
export const THREE_SHARDS_BYTES = 5 * 1024 ** 3;
export const TWO_SHARDS_BYTES = 2.75 * 1024 ** 3;

/** The kernel's critical level (`kern.memorystatus_vm_pressure_level`). */
export const PRESSURE_CRITICAL = 4;

export type ShardPlan = {
  /** How many shards run at a time: 1, 2 or 3. */
  readonly atOnce: number;
  /** atOnce === 1, kept for the history's earlier lines. */
  readonly serial: boolean;
  /** One sentence for the output, numbers included. */
  readonly why: string;
  readonly pressure: number | null;
  readonly availableGb: number | null;
  readonly swapGb: number | null;
  readonly swapPagesPerSec: number | null;
};

const gbOf = (bytes: number | null): number | null => (bytes === null ? null : Math.round((bytes / 1024 ** 3) * 10) / 10);

/** "Three shards at once" and the rest, for the output. Pure. */
export function shardPlanHeadline(plan: Pick<ShardPlan, "atOnce">): string {
  if (plan.atOnce >= E2E_SHARDS) return "Three shards at once";
  if (plan.atOnce === 2) return "Two shards at once, then the third";
  return "Three shards, one after another";
}

/**
 * HOW MANY SHARDS AT ONCE. Pure.
 *
 * As many as the pages macOS can hand over without compressing or swapping
 * one in use (`available`) cover. Short of that, starting them pushes the
 * difference out of other processes within seconds, and the gate's own servers
 * and browsers then stall for tens of seconds at a time getting pages back: a
 * test that takes 7 s times out at 50.
 *
 * A reading that cannot be taken changes nothing: three at once, as before.
 */
export function shardPlan(m: MemoryReading, override?: string): ShardPlan {
  const facts = {
    pressure: m.pressure,
    availableGb: gbOf(m.available),
    swapGb: gbOf(m.swapUsed),
    swapPagesPerSec: m.swapRate,
  };
  const plan = (atOnce: number, why: string): ShardPlan => ({ atOnce, serial: atOnce === 1, why, ...facts });
  const forced = Number(override);
  if (override && Number.isInteger(forced) && forced >= 1 && forced <= E2E_SHARDS) return plan(forced, `${AT_ONCE_ENV}=${forced}.`);
  if (m.pressure !== null && m.pressure >= PRESSURE_CRITICAL) return plan(1, "the kernel reports critical memory pressure.");
  if (m.available === null) return plan(E2E_SHARDS, "memory could not be read, so nothing changes.");
  const swapping = m.swapRate !== null ? `, swapping ${m.swapRate} pages a second` : "";
  const have = `${facts.availableGb} GB of memory is available`;
  if (m.available >= THREE_SHARDS_BYTES) return plan(E2E_SHARDS, `${have}, enough for the ${gbOf(THREE_SHARDS_BYTES)} GB three shards take.`);
  if (m.available >= TWO_SHARDS_BYTES) {
    return plan(2, `${have}, enough for two shards at once and short of the ${gbOf(THREE_SHARDS_BYTES)} GB three take${swapping}.`);
  }
  return plan(1, `${have}, short of the ${TWO_SHARDS_BYTES / 1024 ** 3} GB two shards at once need${swapping}.`);
}

// ── which spec files each shard runs ─────────────────────────────────────────

/**
 * 🛑 SHARDS SPLIT BY RECORDED TIME, NOT BY PLAYWRIGHT'S `--shard=N/3`.
 *
 * Playwright's own sharding hands each shard a contiguous, alphabetical run of
 * files by test count. The seven `find-a-therapist-*` specs sort together and
 * are ~480 s of ~770 s, so they all landed in shard 2, which ran ~480 s while
 * shard 3 ran ~90 s (CI medians, trains 120 to 125). Every shard instead gets an
 * explicit file list here, split greedily (longest file first, onto the shard
 * with the least time so far) by the seconds in E2E_DURATIONS. A file with no
 * recorded time weighs the median. `bun scripts/dev/e2e-durations.ts` rewrites
 * the record from a run's JSON summaries.
 *
 * The same split on the laptop and on every runner: it reads only the tree.
 */
export const E2E_DIR = "tests/e2e";
export const E2E_DURATIONS = "scripts/lib/e2e-durations.json";

/** Every spec file under tests/e2e, as repo-relative posix paths, sorted. */
export function e2eSpecFiles(root: string): string[] {
  return (readdirSync(join(root, E2E_DIR), { recursive: true }) as string[])
    .map((p) => p.split(sep).join("/"))
    .filter((p) => p.endsWith(".spec.ts"))
    .map((p) => `${E2E_DIR}/${p}`)
    .sort(byName);
}

const byName = (a: string, z: string): number => (a < z ? -1 : a > z ? 1 : 0);

/** The recorded seconds per spec file. */
export function readDurations(root: string): Record<string, number> {
  return JSON.parse(readFileSync(join(root, E2E_DURATIONS), "utf8")) as Record<string, number>;
}

/** Split `files` into `shards` lists by recorded time. Pure, deterministic. */
export function splitSpecs(files: readonly string[], recorded: Readonly<Record<string, number>>, shards = E2E_SHARDS): string[][] {
  const known = files.map((f) => recorded[f]).filter((s): s is number => typeof s === "number").sort((a, z) => a - z);
  const mid = Math.floor(known.length / 2);
  const median = known.length === 0 ? 1 : known.length % 2 ? known[mid]! : (known[mid - 1]! + known[mid]!) / 2;
  // A floor, so a file recorded at 0.0 s still counts and no shard is left empty.
  const weight = (f: string): number => Math.max(0.1, recorded[f] ?? median);
  const bins = Array.from({ length: shards }, () => ({ files: [] as string[], secs: 0 }));
  for (const file of [...files].sort((a, z) => weight(z) - weight(a) || byName(a, z))) {
    const bin = bins.reduce((least, b) => (b.secs < least.secs ? b : least));
    bin.files.push(file);
    bin.secs += weight(file);
  }
  const split = bins.map((b) => b.files.sort(byName));
  assertPartition(files, split);
  return split;
}

/**
 * 🛑 EVERY SPEC IN EXACTLY ONE SHARD, AND EACH LIST SELECTS ONLY ITSELF.
 *
 * Playwright reads each file argument as a case-insensitive regular expression
 * over the file's path, so a name that also matched another spec would run
 * that spec in a second shard too. And an empty list would be no filter at all,
 * which runs the whole suite.
 */
export function assertPartition(files: readonly string[], split: readonly (readonly string[])[]): void {
  const seen = new Map<string, number>();
  for (const f of split.flat()) seen.set(f, (seen.get(f) ?? 0) + 1);
  const wrong = files.filter((f) => seen.get(f) !== 1);
  const extra = [...seen.keys()].filter((f) => !files.includes(f));
  if (wrong.length || extra.length) throw new Error(`e2e shards must hold every spec exactly once: ${[...wrong, ...extra].join(", ")}`);
  if (files.length >= split.length && split.some((list) => list.length === 0)) throw new Error("an e2e shard has no specs, which Playwright would read as every spec");
  for (const f of files) {
    const re = new RegExp(f, "i");
    const hits = files.filter((other) => re.test(other));
    if (hits.length !== 1) throw new Error(`the e2e filter ${f} also selects ${hits.filter((h) => h !== f).join(", ")}`);
  }
}

/** The spec files shard `shard` runs, from the tree at `root`. */
export function specsForShard(root: string, shard: number): string[] {
  assertShard(shard);
  return splitSpecs(e2eSpecFiles(root), readDurations(root))[shard - 1]!;
}
