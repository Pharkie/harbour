import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { sql } from "drizzle-orm";

import { checkoutComment, stampCheckoutSql } from "../../scripts/lib/worktree-clean.js";
import { auditLedger, type JournalEntry } from "../../src/db/migration-ledger.js";

// Integration-test harness. Runs against a REAL throwaway Postgres
// (TEST_DATABASE_URL) so the things pure unit tests can't see — transaction
// atomicity, unique-constraint races, cascade behaviour — are actually
// exercised. The DB is migrated once; each test starts from emptied tables.
//
// An unreachable test database FAILS the run, with the address in the message.
// On a machine without Postgres, `SKIP_DB_TESTS=1 bun run test` skips the
// integration files instead; CI and the gate never set it.
//
// ── ONE DATABASE PER CHECKOUT ────────────────────────────────────────────────
// resetDb() empties every table. When two runs share a database — parallel
// Claude sessions in separate .claude/worktrees, or a second terminal — those
// resets deadlock and each run's rows vanish under
// the other. It does not look like contention; it looks like product bugs:
// duplicate-key on membership_tiers, foreign-key violations on
// member_work_locations, wrong totals in reports.
//
// So the default database name is derived from the checkout path: every
// worktree gets its own, created on first use, and concurrent sessions cannot
// collide. Set TEST_DATABASE_URL to override — CI does, pinning the plain
// `harbour_test` name it creates itself. HARBOUR_PG_SERVER (`postgres://user@host:port`,
// the password in PGPASSWORD) moves the server without naming the database.

const workspaceId = createHash("sha1").update(process.cwd()).digest("hex").slice(0, 8);

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? `${process.env.HARBOUR_PG_SERVER ?? "postgres://harbour:harbour@localhost:5432"}/harbour_test_${workspaceId}`;

let dbPromise: Promise<typeof import("../../src/db/client.js")["db"]> | null = null;
let available: boolean | null = null;
/** What the connection `testDbAvailable()` opened found in the migration
 *  ledger, so `getTestDb()` need not open another to ask again. */
let ledgerCurrent: boolean | null = null;

type Sql = import("postgres").Sql;

/** Seconds to wait for a connection before calling the server unreachable. A
 *  busy server or a slow link takes a few; a server that is not there refuses
 *  at once. */
const CONNECT_TIMEOUT_S = 10;

const databaseName = (): string => new URL(TEST_DATABASE_URL).pathname.slice(1);

/** Create the per-checkout database. Connects to the server's `postgres`
 *  maintenance db to do it, so nothing has to exist up front, and is tolerant
 *  of two runs racing to create it (42P04 = duplicate_database). */
async function createDatabase(name: string): Promise<void> {
  const maintenance = new URL(TEST_DATABASE_URL);
  maintenance.pathname = "/postgres";
  const postgres = (await import("postgres")).default;
  const admin = postgres(maintenance.toString(), { max: 1, connect_timeout: CONNECT_TIMEOUT_S });
  try {
    // Identifier can't be parameterised, hence unsafe(); `name` is a sha1-derived
    // literal from this file, never user input.
    await admin.unsafe(`create database "${name}"`);
  } catch (err) {
    if ((err as { code?: string }).code !== "42P04") throw err;
  } finally {
    await admin.end();
  }
}

/** One connection to the test database, made first when it is not there
 *  (3D000 = invalid_catalog_name). ONE for every check a file makes before its
 *  pool opens, because every test file is its own process and asks all of them
 *  again: a connection to the shared server is ~15 ms of handshake and
 *  authentication, some 260 times a run. */
async function openTestDb(): Promise<Sql> {
  const postgres = (await import("postgres")).default;
  const open = () => postgres(TEST_DATABASE_URL, { max: 1, connect_timeout: CONNECT_TIMEOUT_S, onnotice: () => {} });
  const first = open();
  try {
    await first`select 1`;
    return first;
  } catch (err) {
    await first.end({ timeout: 1 }).catch(() => {});
    if ((err as { code?: string }).code !== "3D000" || !databaseName()) throw err;
  }
  await createDatabase(databaseName());
  const second = open();
  await second`select 1`;
  return second;
}

/**
 * Make the test database what the suite expects of it, on the connection
 * `testDbAvailable()` already holds. Writes only what is not already so.
 *
 * 🛑 RECORD WHERE THIS CHECKOUT IS, so the orphan sweep can tell a test
 * database whose worktree has been deleted from one whose session is between
 * runs. `process.cwd()` is what `workspaceId` above is hashed from, so the
 * recorded path and the id in the name are the same thing. Checked every run,
 * so a database made before this back-fills itself. See
 * scripts/lib/orphan-sweep.ts.
 *
 * 🛑 AND NO COMMIT WAITS FOR THE DISK. `synchronous_commit = off` on THIS
 * database only: a commit returns once its WAL record is written, not once it
 * is flushed. That is what durability across a server crash costs, and a test
 * database that loses its last half-second in a crash loses nothing anybody
 * wants; every test still sees exactly what every committed transaction wrote.
 * An autocommitted insert into the Docker container costs ~0.9 ms on and
 * ~0.5 ms off, and the suite makes tens of thousands of them.
 */
async function prepareTestDb(conn: Sql, name: string): Promise<void> {
  const want = checkoutComment(process.cwd());
  const [state] = await conn<{ sync: string; stamp: string | null }[]>`
    select current_setting('synchronous_commit') as sync, shobj_description(d.oid, 'pg_database') as stamp
    from pg_database d where d.datname = current_database()`;
  if (state?.stamp !== want) await conn.unsafe(stampCheckoutSql(name, process.cwd()));
  // Best effort: a role that may not alter the database runs the suite with
  // durable commits, which is slower and nothing else.
  if (state?.sync !== "off") await conn.unsafe(`alter database "${name.replaceAll('"', '""')}" set synchronous_commit = off`).catch(() => {});
}

/** Is a test database reachable? Cached. Drives describe.skipIf, which skips
 *  only when somebody asked to (SKIP_DB_TESTS); otherwise unreachable throws,
 *  because a run that skipped every integration test still exits 0. */
export async function testDbAvailable(): Promise<boolean> {
  if (available !== null) return available;
  try {
    const conn = await openTestDb();
    try {
      const name = databaseName();
      if (name) await prepareTestDb(conn, name);
      ledgerCurrent = await ledgerIsCurrent(conn);
    } finally {
      await conn.end({ timeout: 2 });
    }
    available = true;
  } catch (err) {
    // Skipping is opt-in: a skip would let the whole integration layer (billing,
    // renewal, auth, 2fa) pass green and hide regressions. REQUIRE_TEST_DB (CI
    // and the gate) refuses even the opt-in.
    if (process.env.REQUIRE_TEST_DB || !process.env.SKIP_DB_TESTS) {
      const shown = TEST_DATABASE_URL.replace(/\/\/[^@/]*@/, "//");
      throw new Error(`The test database at ${shown} is unreachable: ${(err as Error).message}. Start Postgres, or set SKIP_DB_TESTS=1 to run without the integration tests.`, { cause: err });
    }
    available = false;
  }
  return available;
}

/**
 * The reset statement, built once per process.
 *
 * A plpgsql DO block: probe each table for a single row and DELETE from the
 * ones that have any, children before parents so no foreign key ever refuses.
 * One round trip, and the probes never leave the server. Only the table NAMES
 * and their order are cached — the schema cannot change under a run, because
 * migrations finish before the first test. The probing itself runs on every
 * call, so a table a test fills with its own inserts is caught by the next
 * reset.
 */
let resetSqlPromise: Promise<string> | null = null;
function resetSql(): Promise<string> {
  resetSqlPromise ??= (async () => {
    const db = await getTestDb();
    const rows = await db.execute<{ tablename: string }>(
      sql`select tablename from pg_tables where schemaname = 'public' and tablename <> '__drizzle_migrations' order by tablename`,
    );
    const fks = await db.execute<{ child: string; parent: string }>(sql`
      select cc.relname as child, pc.relname as parent
      from pg_constraint c
      join pg_class cc on cc.oid = c.conrelid join pg_namespace cn on cn.oid = cc.relnamespace
      join pg_class pc on pc.oid = c.confrelid
      where c.contype = 'f' and cn.nspname = 'public'`);
    const order = childrenFirst(rows.map((r) => r.tablename), fks);
    // Literals for a plpgsql array, so they are quoted as strings here and as
    // identifiers by format('%I') inside the block.
    const list = order.map((t) => `'${t.replace(/'/g, "''")}'`).join(", ");
    if (!list) return "select 1";
    return `
do $harbour_reset$
declare
  t text;
  has_rows boolean;
begin
  foreach t in array array[${list}] loop
    execute format('select exists (select 1 from %I limit 1)', t) into has_rows;
    if has_rows then execute format('delete from %I', t); end if;
  end loop;
end
$harbour_reset$;`;
  })();
  return resetSqlPromise;
}

/** Every table after every table that points at it, so deleting in this order
 *  empties a child before its parent. A table pointing at itself is emptied in
 *  one statement, which Postgres checks at its end. The schema has no cycle
 *  between tables; one would throw here, loudly, rather than reset half a
 *  database. */
function childrenFirst(tables: string[], fks: readonly { child: string; parent: string }[]): string[] {
  const children = new Map<string, Set<string>>(tables.map((t) => [t, new Set<string>()]));
  for (const { child, parent } of fks) {
    if (child !== parent && children.has(child) && children.has(parent)) children.get(parent)!.add(child);
  }
  const order: string[] = [];
  const placed = new Set<string>();
  const visiting = new Set<string>();
  const place = (t: string) => {
    if (placed.has(t)) return;
    if (visiting.has(t)) throw new Error(`resetDb: a foreign-key cycle through ${t}; no delete order empties it`);
    visiting.add(t);
    for (const c of children.get(t)!) place(c);
    visiting.delete(t);
    placed.add(t);
    order.push(t);
  };
  for (const t of tables) place(t);
  return order;
}

/**
 * Is this database already at the journal's high-water mark?
 *
 * Vitest gives every test FILE its own process, so `getTestDb()`'s memo is
 * per-file, not per-run: without this check every file would shell out to
 * drizzle-kit (~580ms each) to re-confirm migrations the first file applied.
 *
 * 🛑 IT COMPARES TIMESTAMPS, NOT COUNTS. `auditLedger()` — the same comparison
 * the deploy's guard and `worktree-db.ts` run — matches each journal `when`
 * against a ledger `created_at`. A count nets out: one entry a merge left
 * skipped plus one stray ledger row totals correctly, so counting would call a
 * database missing a table "current" and the suite would fail later, on a
 * column nobody mentions. Deliberately conservative: any doubt — no ledger, no
 * journal, an unreadable query — falls through to the real migrate. It can cost
 * a needless 580ms; it can never skip a migration that has not run.
 */
async function ledgerIsCurrent(conn: Sql): Promise<boolean> {
  try {
    const journalPath = join(process.cwd(), "src/db/migrations/meta/_journal.json");
    if (!existsSync(journalPath)) return false;
    const entries = (JSON.parse(readFileSync(journalPath, "utf8")) as { entries?: JournalEntry[] }).entries ?? [];
    if (entries.length === 0) return false;
    const rows = await conn<{ created_at: string }[]>`select created_at from drizzle.__drizzle_migrations`;
    const audit = auditLedger(
      entries,
      rows.map((r) => r.created_at),
    );
    return audit.skipped.length === 0 && audit.pending.length === 0;
  } catch {
    return false;
  }
}

/** The same question on a connection of its own, for a file that reaches
 *  `getTestDb()` without `testDbAvailable()` having answered it. */
async function migrationsAreCurrent(): Promise<boolean> {
  if (ledgerCurrent !== null) return ledgerCurrent;
  try {
    const pg = (await import("postgres")).default;
    const probe = pg(TEST_DATABASE_URL, { max: 1, connect_timeout: 5, onnotice: () => {} });
    try {
      return await ledgerIsCurrent(probe);
    } finally {
      await probe.end({ timeout: 2 });
    }
  } catch {
    return false;
  }
}

/** The migrated test db client. Migrations run once per process via drizzle-kit
 *  against TEST_DATABASE_URL — skipped when the ledger is already current; the
 *  client is then imported with that URL set. */
export async function getTestDb() {
  if (!dbPromise) {
    dbPromise = (async () => {
      if (!(await migrationsAreCurrent())) {
        execSync("bun run db:migrate", {
          env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL },
          stdio: "pipe",
        });
      }
      process.env.DATABASE_URL = TEST_DATABASE_URL;
      const { db } = await import("../../src/db/client.js");
      return db;
    })();
  }
  return dbPromise;
}

/**
 * Give a test person staff roles the way the app does (`setStaffRoles`): a
 * `member_roles` row each, which is what Harbour reads.
 */
export async function grantRoles(memberId: string, roles: readonly string[]): Promise<void> {
  const db = await getTestDb();
  const { setStaffRoles } = await import("../../src/services/staff-roles.js");
  const { isStaffRole } = await import("../../src/lib/capabilities.js");
  await setStaffRoles(db, memberId, roles.filter(isStaffRole));
}

/**
 * Empty every table (FK-safe) so each test starts clean.
 *
 * 🛑 IT DELETES, IT DOES NOT TRUNCATE. A truncated relation gets a new
 * relfilenode, a file create plus a catalog write synced at commit, so a
 * truncate costs per TABLE, not per row: 150 ms median for eight empty tables
 * on the shared container under fleet load, against 0.6 ms to DELETE from
 * them, with `synchronous_commit` making no difference. At some 2,400 resets a
 * run that was over half the integration suite's time (626 s of 1,134 s,
 * 18 Oct). A test's tables hold a handful of rows, so deleting them is the
 * cheap end of the same result, without a transaction's constraints on what a
 * test may do.
 *
 * 🛑 THIS IS ONLY EQUIVALENT BECAUSE OF TWO SCHEMA FACTS, both asserted by
 * `reset-db-equivalence.integration.test.ts` so they cannot drift silently:
 *   - the schema has NO sequences and no identity/serial columns, so there is
 *     no counter a delete leaves advanced where `restart identity` would have
 *     reset it;
 *   - the only delete trigger updates guest proposals, already empty when
 *     members are deleted. No truncate trigger is skipped.
 * Every table holding rows is emptied, children first, so no foreign key's
 * delete rule (cascade, set null or restrict) ever meets a row it would act on.
 */
export async function resetDb() {
  const db = await getTestDb();
  await db.execute(sql.raw(await resetSql()));

  // Every real environment has exactly one app_settings row — seeded on install and
  // maintained in Settings. Truncating leaves the test DB in a state production is
  // never in, so services that read a configured value (journal prices, the UKCP
  // registration fee) throw for a reason that has nothing to do with the test.
  // Restore the row so tests exercise the configured path, which is the real one.
  const { DEFAULT_SETTINGS } = await import("../../src/services/settings.js");
  const { appSettings } = await import("../../src/db/schema/index.js");
  await db.insert(appSettings).values(DEFAULT_SETTINGS).onConflictDoNothing();
}

/**
 * What a Checkout Session for these contribution rows reports: their summed
 * amount and currency, as `amount_total` and `currency`. Settlement refuses a
 * payment that charged anything else (`stripe-settlement-amount.ts`).
 */
export async function paidFor(ids: string[]): Promise<{ amount_total: number; currency: string }> {
  const db = await getTestDb();
  const { inArray } = await import("drizzle-orm");
  const { contributions } = await import("../../src/db/schema/index.js");
  const uuids = ids.filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
  const rows = uuids.length ? await db.select({ amountPennies: contributions.amountPennies, currency: contributions.currency }).from(contributions).where(inArray(contributions.id, uuids)) : [];
  return { amount_total: rows.reduce((n, r) => n + r.amountPennies, 0), currency: rows[0]?.currency ?? "gbp" };
}
