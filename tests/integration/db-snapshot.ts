import { sql } from "drizzle-orm";

import { getTestDb, resetDb } from "./helpers.js";

/**
 * A world built ONCE through the services, put back before each test.
 *
 * Some files need the same expensive fixture for every test (two events with a
 * booking, a call for proposals and a proposal each; a page tree published
 * through the editor) and used to build it again in `beforeEach`, through a
 * dozen service calls, a hundred times a file. Building it once and copying
 * its rows back is the same database for the test to start from, at the cost
 * of one round trip.
 *
 * `takeSnapshot()` copies every public table holding rows into the
 * `harbour_snapshot` schema; `restoreSnapshot()` empties the public tables as
 * `resetDb()` does and copies those rows back, parents before children, in one
 * statement. The rows come back exactly as they were written: the same ids,
 * the same timestamps, the same JSON.
 *
 * 🛑 ONLY THE DATABASE COMES BACK. The site's navigation, footer, live-path
 * and settings caches are off under vitest, so none holds a previous test's
 * rows; anything else a service keeps in the process (a limiter's clock) is
 * the file's to clear. Files under STORAGE_DIR are not copied either: a
 * fixture whose rows point at stored bytes needs those bytes left alone by its
 * tests.
 *
 * Safe because the schema has no sequences (reset-db-equivalence
 * .integration.test.ts), so a copied row carries everything a written one
 * does. Its only triggers check an inserted page's or article's address is
 * free, which rows that already stood together pass. Generated columns are
 * left to Postgres to compute again.
 */

const SNAPSHOT = "harbour_snapshot";

export type DbSnapshot = { readonly restoreSql: string; readonly tables: readonly string[] };

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Copy every public table that holds rows into the snapshot schema, and build
 *  the statement that copies them back. */
export async function takeSnapshot(): Promise<DbSnapshot> {
  const db = await getTestDb();
  const tables = (
    await db.execute<{ tablename: string }>(sql`select tablename from pg_tables where schemaname = 'public' and tablename <> '__drizzle_migrations' order by tablename`)
  ).map((r) => r.tablename);
  const full: string[] = [];
  for (const t of tables) {
    const [row] = await db.execute<{ has: boolean }>(sql.raw(`select exists (select 1 from public.${ident(t)}) as has`));
    if (row?.has) full.push(t);
  }

  // Parents before children, so every foreign key finds its row. A table that
  // points at itself is copied in one statement, which Postgres checks at its
  // end. The schema has no cycle between tables; one would fail here, loudly.
  const fks = await db.execute<{ child: string; parent: string }>(sql`
    select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent
    from pg_constraint c join pg_namespace n on n.oid = c.connamespace
    where c.contype = 'f' and n.nspname = 'public'`);
  const unquote = (name: string) => name.replace(/^"|"$/g, "").replace(/""/g, '"');
  const parents = new Map<string, Set<string>>(full.map((t) => [t, new Set<string>()]));
  for (const { child, parent } of fks) {
    const c = unquote(child);
    const p = unquote(parent);
    if (c !== p && parents.has(c) && parents.has(p)) parents.get(c)!.add(p);
  }
  const order: string[] = [];
  const placed = new Set<string>();
  const visiting = new Set<string>();
  const place = (t: string) => {
    if (placed.has(t)) return;
    if (visiting.has(t)) throw new Error(`takeSnapshot: a foreign-key cycle through ${t}; copy order cannot be decided`);
    visiting.add(t);
    for (const p of parents.get(t)!) place(p);
    visiting.delete(t);
    placed.add(t);
    order.push(t);
  };
  for (const t of full) place(t);

  const cols = await db.execute<{ table_name: string; column_name: string }>(sql`
    select table_name, column_name from information_schema.columns
    where table_schema = 'public' and is_generated = 'NEVER'
    order by table_name, ordinal_position`);
  const columnsOf = new Map<string, string[]>();
  for (const c of cols) {
    if (!columnsOf.has(c.table_name)) columnsOf.set(c.table_name, []);
    columnsOf.get(c.table_name)!.push(ident(c.column_name));
  }

  await db.execute(sql.raw(`drop schema if exists ${SNAPSHOT} cascade`));
  await db.execute(sql.raw(`create schema ${SNAPSHOT}`));
  for (const t of order) await db.execute(sql.raw(`create table ${SNAPSHOT}.${ident(t)} as select * from public.${ident(t)}`));

  const inserts = order.map((t) => {
    const list = columnsOf.get(t)!.join(", ");
    return `insert into public.${ident(t)} (${list}) select ${list} from ${SNAPSHOT}.${ident(t)};`;
  });
  // resetDb() puts the default settings row back; the snapshot carries the
  // fixture's own, which is the one to restore.
  const settingsFirst = order.includes("app_settings") ? "delete from public.app_settings;\n" : "";
  return { tables: order, restoreSql: `do $harbour_restore$ begin\n${settingsFirst}${inserts.join("\n")}\nend $harbour_restore$;` };
}

/** Empty the public tables, as `resetDb()` does, and copy the snapshot back. */
export async function restoreSnapshot(snapshot: DbSnapshot): Promise<void> {
  await resetDb();
  const db = await getTestDb();
  await db.execute(sql.raw(snapshot.restoreSql));
}

/** Drop the snapshot schema, so nothing outside `public` outlives the file. */
export async function dropSnapshot(): Promise<void> {
  const db = await getTestDb();
  await db.execute(sql.raw(`drop schema if exists ${SNAPSHOT} cascade`));
}
