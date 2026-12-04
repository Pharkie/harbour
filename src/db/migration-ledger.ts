// Compare a database's drizzle ledger against the migration journal, and say
// precisely which entries that database will NEVER run.
//
// Pure: no filesystem, no database, no imports. The callers supply both sides —
// `scripts/ops/check-migration-ledger.ts` on a deploy, `scripts/dev/worktree-db.ts`
// in front of `bun run dev` — so the one comparison is written once and tested
// once (`tests/unit/migration-ledger.test.ts`).
//
// ── HOW DRIZZLE DECIDES WHAT TO RUN ─────────────────────────────────────────
// Read off `PgDialect.migrate` in node_modules/drizzle-orm/pg-core/dialect.js,
// not from memory:
//
//     select id, hash, created_at from drizzle.__drizzle_migrations
//       order by created_at desc limit 1
//     ... if (Number(last.created_at) < migration.folderMillis) -> run it
//
// ONE row — the highest `created_at` — and every journal entry above it runs.
// `created_at` is the journal entry's `when`; `hash` is the sha256 of the raw
// .sql file. Nothing compares hashes, and nothing looks for gaps. So an entry
// whose `when` sits below that high-water mark is skipped IN SILENCE:
// "migrations applied successfully!", exit 0, no table, no ledger row.
//
// ── WHY THAT CAN HAPPEN WITH NOBODY AT FAULT ────────────────────────────────
// 🛑 THIS IS NOT AN AUTHORING MISTAKE, AND `db:new` CANNOT PREVENT IT.
// `bun run db:new` stamps `when` as max(now, last + 1), which is monotonic in
// the JOURNAL — `tests/unit/migrations-journal.test.ts` proves it stays so. But
// it is monotonic in AUTHORING order, and a database is written in MERGE order.
// Two branches authored the same morning, merged the other way round, and the
// earlier `when` arrives at prod after the later one has already been applied:
//
//   A authors 03:03, merges first, a release applies it -> ledger mark 03:03
//   B authored 02:47, merges second -> its entry sits BELOW the mark forever
//
// A release fails only if a LATER migration touches what the skipped one
// creates; without that dependency it deploys with tables missing and exits 0.
//
// So the guard is not a check on whether authors followed the rule. It is a
// check on the one thing no author controls: the order two branches land in.

export type JournalEntry = { tag: string; when: number };

export type LedgerAudit = {
  /** The single row drizzle consults: the highest `created_at`, or null on a database with no ledger. */
  highWater: number | null;
  /** Journal entries at or below the high-water mark with no ledger row. `db:migrate` will never run these. */
  skipped: JournalEntry[];
  /** Journal entries above the high-water mark: the ordinary work of a deploy, and fine before one. */
  pending: JournalEntry[];
  /**
   * Ledger timestamps matching no journal entry, at or below the journal's newest `when`.
   * A hand-written or renumbered row — the ledger disagrees with the repo about what ran.
   */
  unknown: number[];
  /**
   * Ledger timestamps ABOVE the journal's newest `when`. Not a fault: it is what an older
   * checkout sees, i.e. a rollback redeploying a commit whose journal is shorter than the
   * database. Counting rows instead of matching them fails that case for no reason.
   */
  ahead: number[];
};

/**
 * @param entries  the journal's entries, in any order.
 * @param ledgerCreatedAt  every `created_at` in drizzle.__drizzle_migrations. Accepts strings
 *   because postgres.js returns bigint columns as strings — prod's ledger really does hand
 *   back `"1787632395974"`, and a `===` against a number silently reports the whole database
 *   as skipped.
 */
export function auditLedger(
  entries: readonly JournalEntry[],
  ledgerCreatedAt: readonly (number | string | bigint)[],
  /** A journal that opens with a baseline stands in for the history up to the baseline's
   *  `when`: ledger rows at or below it are that history, not strangers. */
  coveredUpTo?: number,
): LedgerAudit {
  const applied = new Set<number>();
  for (const value of ledgerCreatedAt) {
    const n = Number(value);
    if (Number.isFinite(n)) applied.add(n);
  }

  const highWater = applied.size > 0 ? Math.max(...applied) : null;
  const journalTail = entries.length > 0 ? Math.max(...entries.map((e) => e.when)) : null;

  const skipped: JournalEntry[] = [];
  const pending: JournalEntry[] = [];
  for (const entry of [...entries].sort((a, b) => a.when - b.when)) {
    if (applied.has(entry.when)) continue;
    // An empty ledger has no high-water mark, so nothing is below it: a database
    // that has never been migrated is entirely PENDING, and must not fail a deploy.
    if (highWater !== null && entry.when <= highWater) skipped.push(entry);
    else pending.push(entry);
  }

  const known = new Set(entries.map((e) => e.when));
  const unknown: number[] = [];
  const ahead: number[] = [];
  for (const stamp of [...applied].sort((a, b) => a - b)) {
    if (known.has(stamp)) continue;
    if (coveredUpTo !== undefined && stamp <= coveredUpTo) continue;
    if (journalTail !== null && stamp > journalTail) ahead.push(stamp);
    else unknown.push(stamp);
  }

  return { highWater, skipped, pending, unknown, ahead };
}

// ── THE BASELINE GUARD (open-source split, phase 9 step 5) ──────────────────
// The public repo's migrations folder opens with ONE baseline entry, stamped
// with the `when` of the last history migration it covers (src/db/baseline/).
// A database built from the history already holds that `created_at`, so drizzle
// skips the baseline. A database that is BEHIND the baseline's history holds a
// lower high-water mark, so drizzle would run the baseline's CREATE TABLEs
// against live tables. This is the refusal for that.
//
// Active only when the journal being deployed contains the baseline (tag
// `*_baseline`): the history journal, which this repo deploys today, does not,
// and refusing there would block the very deploy that brings a database up to
// the baseline's `when`.

export type BaselineAudit =
  | { verdict: "inactive" } // this journal has no baseline entry
  | { verdict: "fresh"; baseline: JournalEntry } // no ledger rows: the baseline will run, as it should
  | { verdict: "present"; baseline: JournalEntry } // the ledger holds the baseline's `when`
  | { verdict: "missing"; baseline: JournalEntry; highWater: number }; // behind: refuse

export const BASELINE_TAG = /_baseline$/;

export function auditBaseline(
  entries: readonly JournalEntry[],
  ledgerCreatedAt: readonly (number | string | bigint)[],
): BaselineAudit {
  // Only a journal that OPENS with the baseline arms the guard: a `_baseline` suffix on
  // any later entry is just a name.
  const first = [...entries].sort((a, b) => a.when - b.when)[0];
  const baseline = first && BASELINE_TAG.test(first.tag) ? first : undefined;
  if (!baseline) return { verdict: "inactive" };
  const applied = ledgerCreatedAt.map(Number).filter(Number.isFinite);
  if (applied.length === 0) return { verdict: "fresh", baseline };
  if (applied.includes(baseline.when)) return { verdict: "present", baseline };
  return { verdict: "missing", baseline, highWater: Math.max(...applied) };
}
