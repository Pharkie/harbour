import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import postgres from "postgres";

import { isDevDatabase } from "../lib/journal-target.js";

// Repair the drizzle bookkeeping table (drizzle.__drizzle_migrations) so it lines up
// with src/db/migrations/meta/_journal.json, entry for entry.
//
// HOW DRIZZLE ACTUALLY DECIDES WHAT TO RUN — read off `PgDialect.migrate` in
// node_modules/drizzle-orm/pg-core/dialect.js, not from memory:
//
//     select id, hash, created_at from drizzle.__drizzle_migrations
//       order by created_at desc limit 1
//     ... if (Number(last.created_at) < migration.folderMillis) -> run it
//
// It reads ONE row, the highest `created_at`, and re-runs every journal entry whose
// `when` sits above it. The hashes are never compared to anything. So the only state
// that can strand a database is a top row whose `created_at` is EARLIER than the last
// migration actually applied: drizzle then re-runs migrations that already ran, and the
// first CREATE in them fails with "already exists".
//
// The usual cause is a migration renumbered by a parallel session.
// Renumbering moves a `when` onto a different tag
// after the ledger has already recorded the old one, so every row from that point carries
// a timestamp belonging to its neighbour.
//
// 🛑 `drizzle-kit migrate` PRINTS NOTHING WHEN IT FAILS. Its spinner swallows the error
// and the process just exits 1. Getting the real message means running the migrator
// programmatically; docs/conventions.md carries the snippet.
//
// SAFE BY DESIGN: it touches ONLY the bookkeeping table, never the schema; it proves it
// computes hashes the way drizzle does before changing anything; it records only what
// drizzle ALREADY treats as applied and leaves anything above the high-water mark for
// `db:migrate` to apply properly; and without --force it refuses a DATABASE_URL that is
// not the dev server HARBOUR_PG_SERVER names, or, with none named, on this machine
// (lib/journal-target.ts).
//
// Run: bun run db:repair-journal        (--dry-run diagnoses and writes nothing)

const url = process.env.DATABASE_URL ?? "";
const force = process.argv.includes("--force");
const dryRun = process.argv.includes("--dry-run");
// Record journal entries ABOVE the high-water mark too. Only correct when you applied
// them to this database by hand; otherwise it tells drizzle a migration ran when it did not.
const claimAll = process.argv.includes("--claim-all");

if (!url) {
  console.error("DATABASE_URL not set");
  process.exit(1);
}
if (!isDevDatabase(url, process.env.HARBOUR_PG_SERVER) && !force) {
  console.error(`Refusing to run without --force against a DB that is not HARBOUR_PG_SERVER (or, when that is unset, local): ${url.replace(/\/\/[^@]*@/, "//***@")}`);
  process.exit(1);
}

const migDir = join(import.meta.dir, "../../src/db/migrations");
const journal = JSON.parse(readFileSync(join(migDir, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
// sha256 of the raw .sql file — the same computation as drizzle's readMigrationFiles()
// in node_modules/drizzle-orm/migrator.js.
const rows = journal.entries.map((e) => ({
  tag: e.tag,
  hash: createHash("sha256").update(readFileSync(join(migDir, `${e.tag}.sql`), "utf8")).digest("hex"),
  created_at: e.when,
}));

// The two "already exists, skipping" NOTICEs from the create-if-not-exists above are
// noise that buries the diagnosis.
const sql = postgres(url, { onnotice: () => {} });
try {
  await sql`create schema if not exists drizzle`;
  await sql`create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)`;

  const existing = await sql<{ id: number; hash: string; created_at: string }[]>`
    select id, hash, created_at from drizzle.__drizzle_migrations order by id`;

  const byHash = new Map(rows.map((r) => [r.hash, r]));
  const byWhen = new Map(rows.map((r) => [String(r.created_at), r]));

  // Is our hash the same hash drizzle writes? The honest test is how many ledger hashes
  // we RECOGNISE — a different algorithm recognises none of them. Comparing a row's hash
  // against whatever shares its timestamp answers a different question, and answers it
  // wrongly the moment a renumber has moved timestamps between tags: that reads a
  // positional skew as a broken algorithm and aborts on the one case this tool is for.
  const recognised = existing.filter((r) => byHash.has(r.hash)).length;
  if (existing.length === 0) {
    console.log("ledger is empty — nothing to verify against");
  } else if (recognised === 0) {
    console.error(`none of the ${existing.length} ledger hashes match any migration file`);
    console.error("aborting — either the hash algorithm differs from drizzle-kit's, or this is not this project's database.");
    process.exit(2);
  } else if (recognised * 2 < existing.length) {
    console.error(`only ${recognised} of ${existing.length} ledger hashes match a migration file — too few to trust`);
    console.error("aborting — check DATABASE_URL points at this project's database, and that src/db/migrations is intact.");
    process.exit(2);
  }

  // Name what is actually wrong, per row, rather than reporting one undifferentiated
  // "mismatch" count.
  const skewed: string[] = [];
  const stale: string[] = [];
  for (const r of existing) {
    const owner = byHash.get(r.hash); // the file this hash really is
    const claimed = byWhen.get(String(r.created_at)); // the file this timestamp says it is
    if (!owner) {
      stale.push(`  row ${r.id}: hash matches no migration file; timestamp is ${claimed?.tag ?? r.created_at}`);
    } else if (!claimed) {
      skewed.push(`  row ${r.id}: ${owner.tag}, but its timestamp ${r.created_at} matches no journal entry`);
    } else if (owner.tag !== claimed.tag) {
      skewed.push(`  row ${r.id}: hash is ${owner.tag}, timestamp belongs to ${claimed.tag}`);
    }
  }
  if (skewed.length > 0) {
    console.log(`${skewed.length} row(s) offset against the journal — a renumbered migration, which is what this repairs:`);
    for (const line of skewed) console.log(line);
  }
  if (stale.length > 0) {
    console.log(`${stale.length} row(s) carry a hash no file produces — the .sql was edited after it was applied here:`);
    for (const line of stale) console.log(line);
  }
  if (skewed.length === 0 && stale.length === 0) console.log(`${existing.length} ledger rows already line up with the journal`);

  // What may be recorded as applied. Drizzle's high-water mark already treats everything
  // at or below it as applied, so writing those rows states what it believes rather than
  // making a new claim. Entries above it are left pending for `db:migrate`, which applies
  // and records them properly — unless --claim-all says they were applied by hand.
  const highWater = existing.reduce((max, r) => Math.max(max, Number(r.created_at)), 0);
  const inLedger = new Set(existing.map((r) => r.hash));
  const toRecord = claimAll ? rows : rows.filter((r) => r.created_at <= highWater || inLedger.has(r.hash));
  const deferred = rows.filter((r) => !toRecord.includes(r));

  console.log(`\nhigh-water mark: ${highWater}${highWater ? ` (${byWhen.get(String(highWater))?.tag ?? "not in journal"})` : ""}`);
  console.log(`recording ${toRecord.length} of ${rows.length} journal entries as applied (latest: ${toRecord.at(-1)?.tag ?? "none"})`);
  if (deferred.length > 0) {
    console.log(`leaving ${deferred.length} pending for db:migrate: ${deferred.map((r) => r.tag).join(", ")}`);
  }

  if (dryRun) {
    console.log("\n--dry-run: nothing written");
  } else {
    await sql.begin(async (tx) => {
      await tx`delete from drizzle.__drizzle_migrations`;
      for (const r of toRecord) await tx`insert into drizzle.__drizzle_migrations (hash, created_at) values (${r.hash}, ${r.created_at})`;
    });
    console.log(`\ndone — ledger rebuilt from the journal.${deferred.length > 0 ? " Now run: bun run db:migrate" : ""}`);
  }
} finally {
  await sql.end();
}
