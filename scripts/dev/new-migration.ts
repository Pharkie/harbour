// Start a new hand-authored migration:
//
//   bun run db:new ticket_tier_concession
//
// Writes src/db/migrations/<UTC timestamp>_<name>.sql and appends the matching
// entry to meta/_journal.json. Then write the SQL, and mirror the change in
// src/db/schema/. (`db:generate` is guarded and errors on purpose — the
// drizzle-kit snapshots are frozen at 0053, so it would emit a broken diff.)
//
// ── WHY A TIMESTAMP, NOT 0134 ────────────────────────────────────────────────
// Two sessions can both write the same next number, and one then has to
// renumber mid-merge and move every comment that references it. Renumbering is worse
// than it sounds: it moves a `when` onto a different tag after the ledger has
// already recorded the old one, which is the exact state
// `db:repair-journal` exists to unpick. A timestamp cannot collide.
//
// ── WHY THIS SCRIPT AND NOT A HAND-EDIT ──────────────────────────────────────
// The filename is not what drizzle orders by. Read off PgDialect.migrate:
//
//     select id, hash, created_at from drizzle.__drizzle_migrations
//       order by created_at desc limit 1
//     ... if (Number(last.created_at) < migration.folderMillis) -> run it
//
// It reads ONE row — the highest `created_at` — and runs every journal entry
// whose `when` is ABOVE it. So `when`, not the tag, decides everything, and a
// migration whose `when` sits below the high-water mark is skipped IN SILENCE.
// drizzle-kit prints "migrations applied successfully!", exits 0, creates no
// table and writes no ledger row.
//
// That is the trap wall-clock timestamps could have introduced — session A
// authors at 16:00, session B at 16:10, B merges first, and A's migration never
// runs anywhere. So `when` here is `max(now, last + 1)`: monotonic by
// construction, whatever order the files were written in. The tag is derived
// from that same value, so the filename never disagrees with the ordering.
//
// tests/unit/migrations-journal.test.ts holds the invariant, so a journal broken
// by a merge fails the gate rather than a deploy. And `bun run db:restamp` is
// the fix it names: a branch that merges main after main gained a later
// migration moves its own entries above main's tail by this same rule.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { formatJournal, nextWhen, tagFor, type Journal } from "../lib/migration-restamp.js";

const name = process.argv[2];
if (!name || name.startsWith("-")) {
  console.error("Usage: bun run db:new <snake_case_name>\n  e.g. bun run db:new ticket_tier_concession");
  process.exit(1);
}
if (!/^[a-z0-9]+(_[a-z0-9]+)*$/.test(name)) {
  console.error(`"${name}" should be snake_case: lowercase letters, digits and underscores.`);
  process.exit(1);
}

const migDir = join(import.meta.dir, "../../src/db/migrations");
const journalPath = join(migDir, "meta/_journal.json");

const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;

const last = journal.entries.at(-1);
// `max(now, last + 1)`, and the tag formatted out of that same value. Shared
// with `bun run db:restamp`, which re-stamps a branch's entries after a merge of
// main by exactly this rule — one rule, so the two can never disagree.
const when = nextWhen(last?.when, Date.now());
const d = new Date(when);
const tag = tagFor(when, name);
const sqlPath = join(migDir, `${tag}.sql`);
if (existsSync(sqlPath)) {
  console.error(`${tag}.sql already exists.`);
  process.exit(1);
}

writeFileSync(sqlPath, `-- ${name}\n\n`);
journal.entries.push({ idx: (last?.idx ?? -1) + 1, version: last?.version ?? "7", when, tag, breakpoints: true });
writeFileSync(journalPath, formatJournal(journal));

console.log(`Created src/db/migrations/${tag}.sql`);
console.log(`Journal entry idx ${journal.entries.at(-1)!.idx}, when ${when} (UTC ${d.toISOString()})`);
console.log(`\nNext: write the SQL, mirror it in src/db/schema/, then \`bun run db:migrate\`.`);
