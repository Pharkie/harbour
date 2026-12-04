#!/usr/bin/env bun
/**
 * Build THIS checkout's e2e database(s) from nothing, and the uploads
 * directories that go with them.
 *
 *   bun run db:e2e            by hand — derives the name from .env's DATABASE_URL
 *   (a step in `bun run verify`, which passes the derived URL in DATABASE_URL
 *    and the shard count in HARBOUR_E2E_SHARDS)
 *
 * `scripts/lib/e2e-database.ts` carries the reasoning: the e2e phase gets its own
 * per-worktree database so a gate never tests "whatever previous runs left",
 * without destroying the dev data the session is looking at. This is the half
 * that does the work.
 *
 * 🛑 AND IT BUILDS ONE PER SHARD. The gate runs the browser
 * suite as three concurrent Playwright processes, the way ci.yml's matrix does,
 * and a matrix gets three Postgres services and three filesystems for free.
 * `scripts/lib/e2e-shards.ts` derives `harbour_e2e_<id>_s1..3` and
 * `.dev-uploads-<id>-e2e-s1..3`; all three are built here, in parallel, before
 * the first browser starts.
 *
 * 🛑 DROP AND RECREATE, NOT TRUNCATE AND RE-SEED. Two reasons:
 *   1. It is the only version of "fresh" with nothing to argue about — no table
 *      the seed does not know to clear, no sequence left where a previous run
 *      put it, no `rate_limits` row surviving because nothing thought to name it.
 *   2. drizzle runs only journal entries ABOVE the highest `created_at` already
 *      applied, so a long-lived database silently SKIPS a migration that arrives
 *      later with a merge of main — the failure `worktree-db.ts --check` exists
 *      to catch on the dev database. A database created seconds ago cannot be in
 *      that state, so the e2e half of the problem simply stops existing.
 *
 * The uploads directory is removed and recreated for the same reason and one
 * more: `db:seed` writes the site files into it, so a directory left from a
 * previous run would hand the suite files whose rows no longer exist.
 *
 * 🛑 AND IT WILL ONLY EVER DROP A DATABASE `isE2eDatabase()` RECOGNISES. That is
 * the whole safety property here: on this machine one Postgres server holds
 * every session's dev database, and `bun run test:db:clean --drop` without
 * `--mine` can take every live session's data out at once.
 * A `drop database` in a script that runs unattended, in a gate, needs a
 * narrower gun than a comment. The uploads sweep is held to the same rule: it
 * refuses any path that is not one `shardStorageDir()` produces.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

import { databaseNameOf, e2eDatabaseUrl, isE2eDatabase } from "../lib/e2e-database.js";
import { shardCount, shardDatabaseUrl, shardNumbers, shardStorageDir } from "../lib/e2e-shards.js";
import { stampCheckoutSql } from "../lib/worktree-clean.js";

const started = Date.now();

/** The checkout these databases belong to, recorded on each of them so the
 *  orphan sweep can tell a gate's leftovers from a live session's.
 *
 *  The git toplevel, because that is what `scripts/dev/worktree-db.ts` hashes
 *  into the `<id>` these names already carry — `process.cwd()` is the same
 *  directory when `bun run` starts at the package root, and the fallback is
 *  there for the case where git cannot answer at all. */
const CHECKOUT = (() => {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    }).trim();
    return top || process.cwd();
  } catch {
    return process.cwd();
  }
})();

// The gate passes the derived URL in DATABASE_URL; a human running this by hand
// has .env's dev URL, and deriving from it is the whole convenience. Either way
// the name is checked below before anything is dropped.
const given = process.env.DATABASE_URL;
const baseUrl = given && isE2eDatabase(databaseNameOf(given)) ? given : e2eDatabaseUrl(given);

// One per shard when the gate is sharding, otherwise the single database this
// has always built — which is what a by-hand `bun run db:e2e`, and anything
// running the suite unsharded, still gets.
const SHARDS = shardCount(process.env);
const STORAGE = process.env.STORAGE_DIR;

// 🛑 REFUSE TO BUILD SHARD DATABASES WITH NOWHERE TO PUT THEIR FILES, here
// rather than at the e2e step. `db:seed` writes the site files into STORAGE_DIR
// and the suite uploads and deletes real ones, so three shards sharing a
// directory is the hazard this whole arrangement exists to avoid — and the
// orchestrator refuses it anyway, eight minutes later, after three seeds.
if (SHARDS !== null && !STORAGE) {
  console.error(`\n🛑 Sharding was asked for and STORAGE_DIR is not set, so the shards have nowhere of their own to write.`);
  console.error(`   \`bun run db:worktree\` writes it into .env, and \`bun run verify\` reads it from there.\n`);
  process.exit(1);
}

type Target = { readonly label: string; readonly url: string; readonly storage: string | null };

const targets: Target[] =
  SHARDS === null
    ? [{ label: "e2e", url: baseUrl, storage: null }]
    : shardNumbers()
        .filter((shard) => shard <= SHARDS)
        .map((shard) => ({
          label: `shard ${shard}`,
          url: shardDatabaseUrl(baseUrl, shard),
          storage: STORAGE ? shardStorageDir(STORAGE, shard) : null,
        }));

for (const target of targets) {
  const name = databaseNameOf(target.url);
  if (!isE2eDatabase(name)) {
    // Unreachable through either path above, and kept because the cost of being
    // wrong is somebody's dev database.
    console.error(`\n🛑 REFUSING to rebuild \`${name}\`: it is not an e2e database.\n`);
    process.exit(1);
  }
  // The same rule for the files. `-e2e-s<n>` is a suffix only shardStorageDir
  // produces, so a STORAGE_DIR that had somehow arrived as the session's own
  // uploads directory cannot be removed by this.
  if (target.storage !== null && !/-e2e-s[1-9]$/.test(target.storage)) {
    console.error(`\n🛑 REFUSING to empty \`${target.storage}\`: it is not a per-shard e2e uploads directory.\n`);
    process.exit(1);
  }
}

const postgres = (await import("postgres")).default;

/** `bun run <script>` with an explicit environment, as a promise.
 *
 *  🛑 `env` EXPLICITLY, for the reason verify.ts's step loop carries in capitals:
 *  Node inherits an assigned `process.env` and Bun 1.3.13 does not, so a child
 *  spawned without it gets the environment this process STARTED with — which on
 *  the by-hand path is .env's DEV database. That is the bug that made the gate's
 *  env mirroring inert for a week, arriving here. */
function run(script: string, env: Record<string, string>, label: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("bun", ["run", script], { env, stdio: ["ignore", "pipe", "pipe"] });
    let pending = "";
    const emit = (buf: Buffer) => {
      pending += buf.toString();
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      // Prefixed, because three of these run at once and unprefixed seed output
      // from three databases reads as one confusing run.
      for (const line of lines) process.stdout.write(targets.length > 1 ? `[${label}] ${line}\n` : `${line}\n`);
    };
    child.stdout.on("data", emit);
    child.stderr.on("data", emit);
    child.on("close", (code, signal) => {
      if (pending) process.stdout.write(targets.length > 1 ? `[${label}] ${pending}\n` : `${pending}\n`);
      if (code === 0) resolve();
      else reject(new Error(`${label}: \`bun run ${script}\` ${signal ? `was ended by ${signal}` : `exited ${code}`}`));
    });
  });
}

async function build(target: Target): Promise<void> {
  const name = databaseNameOf(target.url);
  const maintenance = new URL(target.url);
  maintenance.pathname = "/postgres";

  const admin = postgres(maintenance.toString(), { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    // `with (force)` terminates other backends first (Postgres 13+; the local
    // container and ci.yml's service are both postgres:17-alpine). Without it a
    // connection left behind by a killed run — src/db/client.ts holds a pool with
    // `idle_timeout: 20` — makes the drop fail with "database is being accessed by
    // other users", which reads as a broken script rather than as a stale process.
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.unsafe(`create database "${name}"`);
    // 🛑 RECORD WHERE THIS CHECKOUT IS. The gate makes three of these per run
    // and the session that started it may never come back to sweep them — so
    // each one carries the path it belongs to, and the next `bun run dev` or
    // gate on this machine drops it once that path is gone. See
    // scripts/lib/orphan-sweep.ts; the drop above re-stamps it every run.
    await admin.unsafe(stampCheckoutSql(name, CHECKOUT));
  } finally {
    await admin.end();
  }

  const childEnv: Record<string, string> = { ...(process.env as Record<string, string>), DATABASE_URL: target.url };
  if (target.storage !== null) {
    rmSync(target.storage, { recursive: true, force: true });
    mkdirSync(target.storage, { recursive: true });
    childEnv.STORAGE_DIR = target.storage;
  }

  await run("db:migrate", childEnv, target.label);
  await run("db:seed", childEnv, target.label);
}

// In parallel: three seeds against one Postgres server is the arrangement three
// runners have, minus the three servers. Serially it is three times 12s of
// wall clock for no reason — they share nothing but the socket.
const results = await Promise.allSettled(targets.map(build));
const broken = results.flatMap((r) => (r.status === "rejected" ? [r.reason as Error] : []));
if (broken.length > 0) {
  for (const err of broken) console.error(`\n🛑 ${err.message}`);
  console.error("");
  process.exit(1);
}

const names = targets.map((t) => databaseNameOf(t.url)).join(", ");
console.log(`\ne2e database${targets.length > 1 ? "s" : ""} ready: ${names} (${((Date.now() - started) / 1000).toFixed(0)}s). The dev database is untouched.`);
