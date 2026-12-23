import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./schema/index.js";
import { env } from "../lib/env.js";

// The ONLY module that opens the database. Everything else goes through the
// service layer (src/services/**), never the client directly. See the
// "API-first, layered" convention in CLAUDE.md / tech-design.md.
//
// Env is read from two places so this works in every context:
//  - process.env  → Bun/Node scripts (seed, migrate) and production (systemd);
//  - import.meta.env → Astro's Vite runtime (dev + build), where .env is loaded
//    onto import.meta.env rather than process.env.
//
// 🛑 THROUGH `env()`, NOT `import.meta.env["DATABASE_URL"]`, AND THE DIFFERENCE
// IS NOT COSMETIC. A literal member access on `import.meta.env` is something
// Vite REPLACES at build time; `env()` reads the object at run time, which the
// build does not bake. A baked value would resolve the database from the
// bundle while every other variable — STORAGE_DIR included — came from the
// environment the server was actually started in: a `bun run preview` started
// by hand (`astro preview` loads no `.env`) would connect to the developer's
// own database and write uploads to Docker's `/data/uploads`, which is not
// writable on a Mac (`ENOENT: mkdir '/data'`, a blank page after any upload).
// One reader means one answer: with no environment, the preview fails at the
// database, by name, before it can mislead anybody. docs/conventions.md
// carries the command that gives it one.
export function resolveDatabaseUrl(): string {
  const url = env("DATABASE_URL");
  if (url) return url;
  throw new Error("DATABASE_URL is not set (see .env.example)");
}

const connectionString = resolveDatabaseUrl();

/**
 * How many connections this process's pool may hold.
 *
 * 🛑 ONE POSTGRES SERVER SERVES EVERY SESSION ON THE MACHINE, and a sharded gate
 * runs SIX app servers at once — three shards, each serving the previewed
 * production build on its base port and a second, Stripe-configured preview on
 * base+1 (playwright.config.ts). Six of these pools plus six pg-boss pools is
 * more of the shared ceiling than one gate has any business taking; past it,
 * Postgres refuses with "sorry, too many clients already" and specs in files a
 * branch never touched go red.
 *
 * So the number is configurable and the DEFAULT IS UNCHANGED: postgres.js's own
 * `max` is 10, production and dev get 10, and only the e2e servers are given a
 * smaller one (playwright.config.ts's serverEnv). TRIMMED THERE RATHER THAN
 * CUT: a pool only reaches 10 by having had 10 requests in flight at once, so
 * the suite really does use that concurrency. The fat on a gate is the pg-boss
 * pool next door, which is full of pollers — see `jobsPoolMax` in
 * services/jobs.ts.
 */
function poolMax(): number | undefined {
  const raw = env("DB_POOL_MAX");
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`DB_POOL_MAX must be a positive integer, not ${raw}`);
  return n;
}

// idle_timeout, because postgres.js never closes an idle connection on its own
// (its defaults are `max: 10, idle_timeout: null`). In `astro dev` every Vite
// program reload re-evaluates this module and mints ANOTHER pool of up to ten,
// and the old one is never ended — so a day of editing across a few worktrees
// walks the dev Postgres up to its limit and everything starts failing with
// "sorry, too many clients already", which reads as a broken database rather
// than a leak. Measured: 95 idle connections from four dev servers. Closing idle
// connections after 20s is the ordinary configuration and costs production
// nothing.
const max = poolMax();
const client = postgres(connectionString, { idle_timeout: 20, ...(max === undefined ? {} : { max }) });

export const db = drizzle(client, { schema });

/** Hold a session advisory lock around an external operation without occupying the
 * application pool or leaving a transaction idle. The dedicated connection is
 * closed on every exit, releasing the lock even when the operation throws. */
export async function withDatabaseSessionLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const session = postgres(connectionString, { max: 1, max_lifetime: null });
  try {
    await session`select pg_advisory_lock(hashtext(${key}))`;
    return await run();
  } finally {
    await session.end();
  }
}

/** The same lock, not waited for: `ran` is false, and `run` is not called, while
 * another session holds it. Postgres releases it if the process dies. */
export async function tryDatabaseSessionLock<T>(key: string, run: (stillHeld: () => Promise<boolean>) => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
  const session = postgres(connectionString, { max: 1, max_lifetime: null });
  try {
    const [row] = await session<{ ok: boolean; pid: number }[]>`select pg_try_advisory_lock(hashtext(${key})) as ok, pg_backend_pid() as pid`;
    if (!row?.ok) return { ran: false };
    // A lost connection loses the lock, and the next query opens another: a new
    // backend, which the first one's id gives away.
    const stillHeld = () => session<{ pid: number }[]>`select pg_backend_pid() as pid`.then(([now]) => now?.pid === row.pid, () => false);
    return { ran: true, value: await run(stillHeld) };
  } finally {
    // With a limit: ending a connection the server has dropped never returns.
    await session.end({ timeout: 2 });
  }
}

/**
 * The database, or a transaction on it.
 *
 * 🛑 HERE BECAUSE IT WAS WRITTEN OUT FOUR TIMES AND ONE OF THEM WAS A LIE. A
 * function that takes either has to say so; `services/site-pages.ts` instead
 * declared `tx: typeof db` and called it `tx as unknown as typeof db` — the
 * only `as unknown as` in the day's sixteen thousand lines, and a cast that
 * would go on compiling if the transaction shape stopped matching.
 *
 * Drizzle has no exported name for a transaction, so this derives it from
 * `db.transaction`'s own callback rather than restating it.
 */
export type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
