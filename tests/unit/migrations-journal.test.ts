import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { hasConflictMarkers } from "../../scripts/lib/migration-restamp";
import { MIGRATION_FOLDERS } from "./_migration-folders";

// The migration journal is the thing drizzle actually obeys, and it is
// hand-authored (`db:generate` is guarded and errors — the drizzle-kit snapshots
// are frozen at 0053). These are the invariants a bad merge breaks.
//
// Both sides of every assertion below come from the real artefacts — the files
// on disk and the journal drizzle will read — never from a value written here.
//
// 🛑 THE ONE THAT MATTERS IS `when`. Read off PgDialect.migrate in
// node_modules/drizzle-orm/pg-core/dialect.js:
//
//     select id, hash, created_at from drizzle.__drizzle_migrations
//       order by created_at desc limit 1
//     ... if (Number(last.created_at) < migration.folderMillis) -> run it
//
// One row, the highest `created_at`, and every journal entry above it runs. So a
// migration whose `when` sits below the high-water mark is skipped IN SILENCE.
// drizzle-kit then prints "migrations applied successfully!", exits 0, creates
// no table and writes no ledger row.
//
// Two sessions merging in the opposite order to the one they authored in is
// exactly how a journal ends up non-monotonic, so this test is the guard that
// catches it on a PR rather than on a deploy. `bun run db:new` makes a correct
// entry; this proves nobody's merge has undone one.

type Entry = { idx: number; version: string; when: number; tag: string; breakpoints: boolean };

/**
 * The tag's own timestamp, in epoch ms — or null for the 0001–0133 sequence,
 * whose names carry no time at all.
 *
 * `scripts/dev/new-migration.ts` FORMATS the tag out of `when` (`const d = new
 * Date(when)`, then the UTC parts), so the two can only ever differ by the
 * sub-second remainder the format drops. That is the invariant below.
 */
function tagMillis(tag: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})_/.exec(tag);
  if (!m) return null;
  return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
}

/**
 * 🛑 GRANDFATHERED, AND IT MAY NEVER GROW BY ONE MORE.
 *
 * These two entries carry a `when` that does not belong to their tag: their
 * filenames say 18:42:39 and 18:43:04, their `when` values say 18:43:15.056 and
 * 18:43:15.057. That is the fingerprint of a merge conflict in _journal.json
 * resolved by hand: two `when`s re-stamped above the tail to restore
 * monotonicity without renaming the files.
 *
 * The ORDER drizzle runs them in is fine, which is why this is a
 * grandfathering rather than a fix: `when` is the only thing drizzle
 * reads, all three are strictly increasing, and all three have long since run
 * everywhere. A LANDED MIGRATION MAY NOT BE EDITED and neither may its journal
 * entry — drizzle never re-reads an applied one, so an edit here would change
 * the repo and not a single database, in silence.
 *
 * What it costs is that `ls` lies: sorted by name, `_standfirst` (18:43:15) sits
 * ABOVE the two that actually run after it. Read the journal, not the directory.
 *
 * A NEW entry landing in this list means a hand-edited journal, which is the
 * thing `bun run db:new` exists to make unnecessary. Fix the entry, not the list.
 */
const HAND_STAMPED_WHEN: readonly string[] = [
  "20260831T184304_site_file_cover",
  "20260831T184239_rename_lapsed_saved_view_to_former_members",
];

/**
 * 🛑 EVERY FAULT A MERGE OF MAIN LEAVES HERE ENDS WITH THE COMMAND THAT FIXES IT.
 * `bun run db:restamp` rebuilds the journal from origin/main's entries, verbatim,
 * then appends this branch's own above main's newest and renames their files to
 * match. It is the whole fix for a conflicted, out-of-order or mis-stamped tail,
 * so the last line a builder reads is the command, not a diff to reason about.
 * Re-stamping by hand is what put the two entries above on this list.
 */
const RESTAMP = "run: bun run db:restamp";
function expectNoneElseRestamp(found: readonly (string | null)[], what: string): void {
  const faults = found.filter((f): f is string => f !== null);
  if (faults.length > 0) throw new Error(`${what}:\n  ${faults.join("\n  ")}\n${RESTAMP}`);
}

describe.each(MIGRATION_FOLDERS)("the drizzle migration journal in $name", ({ name, dir, fromBaseline }) => {
  // A conflicted journal is a SyntaxError at parse otherwise, which names a
  // character position and nothing about what to do.
  const journalText = readFileSync(join(dir, "meta/_journal.json"), "utf8");
  if (hasConflictMarkers(journalText)) {
    throw new Error(`${name}/meta/_journal.json still has merge-conflict markers.\n${RESTAMP}`);
  }
  const journal = JSON.parse(journalText) as { entries: Entry[] };
  const sqlFiles = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .map((f) => f.slice(0, -".sql".length));
  // The two hand-stamped entries are applied history; a tree that starts at the
  // baseline has neither.
  const handStamped: readonly string[] = fromBaseline ? [] : HAND_STAMPED_WHEN;

  it("has entries at all, so an empty read can't pass everything below", () => {
    expect(journal.entries.length).toBeGreaterThan(fromBaseline ? 0 : 100);
    expect(sqlFiles.length).toBeGreaterThan(fromBaseline ? 0 : 100);
  });

  it("gives every entry a file — drizzle throws on a missing one", () => {
    const missing = journal.entries.map((e) => e.tag).filter((tag) => !sqlFiles.includes(tag));
    expectNoneElseRestamp(missing, "Journal entries with no .sql file");
  });

  it("gives every file an entry, so a migration can't sit there never running", () => {
    const tags = new Set(journal.entries.map((e) => e.tag));
    expectNoneElseRestamp(
      sqlFiles.filter((f) => !tags.has(f)),
      ".sql files with no journal entry",
    );
  });

  it("has no duplicate tags — two entries pointing at one file run it twice", () => {
    const tags = journal.entries.map((e) => e.tag);
    expectNoneElseRestamp(
      tags.filter((t, i) => tags.indexOf(t) !== i),
      "Journal entries naming the same file twice",
    );
  });

  it("keeps `when` strictly increasing, or the lower one is silently skipped", () => {
    const inversions = journal.entries.map((e, i) =>
      i > 0 && e.when <= journal.entries[i - 1]!.when ? `${journal.entries[i - 1]!.tag} (${journal.entries[i - 1]!.when}) then ${e.tag} (${e.when})` : null,
    );
    // After a merge of main this is the migration that lost the race: it needs a
    // `when` above main's tail and a tag to match, which is what the command does.
    expectNoneElseRestamp(inversions, "`when` goes backwards, so the lower entry is skipped on any database that has the higher");
  });

  it("keeps `idx` strictly increasing, which is what drizzle numbers by", () => {
    const inversions = journal.entries.map((e, i) =>
      i > 0 && e.idx <= journal.entries[i - 1]!.idx ? `${journal.entries[i - 1]!.tag} (idx ${journal.entries[i - 1]!.idx}) then ${e.tag} (idx ${e.idx})` : null,
    );
    expectNoneElseRestamp(inversions, "`idx` goes backwards or repeats");
  });

  // 🛑 THE TAG AND THE `when` ARE ONE VALUE, AND A JOURNAL WHERE THEY DISAGREE
  // IS A DIRECTORY LISTING THAT LIES.
  //
  // `when` decides everything (see the note at the top); the filename decides
  // what every human, `ls`, every diff and every code comment believes. The
  // generator keeps them the same value by construction — it formats the tag out
  // of `when` — so the only way they come apart is a hand-edit, and the only
  // hand-edit anyone makes to this file is resolving a merge conflict at the
  // tail. Which is exactly when getting it wrong is invisible: run order stays
  // correct, monotonicity stays correct, and the two assertions above stay
  // green while the repo quietly starts telling two different stories about
  // which migration came first.
  //
  // idx 178 and 179 disagree by 11 and 36 seconds. They are grandfathered
  // above, with the reason; everything after them is held to the invariant.
  it("derives every timestamped tag from its own `when`", () => {
    const wrong = journal.entries
      .filter((e) => !handStamped.includes(e.tag))
      .map((e) => {
        const tagMs = tagMillis(e.tag);
        if (tagMs === null) return null; // 0001–0133: no time in the name to disagree with
        const drift = e.when - tagMs;
        // [0, 1000): the generator's tag is `when` truncated to the second, so
        // the whole legitimate difference is the milliseconds the format drops.
        return drift >= 0 && drift < 1000 ? null : `${e.tag} (idx ${e.idx}) when=${e.when} is ${drift}ms from its own tag`;
      });
    expectNoneElseRestamp(
      wrong,
      "A tag and its `when` must be the same instant — `bun run db:new` writes them together. " +
        "Re-stamping a `when` by hand to win a merge leaves the filename saying one thing and drizzle doing another",
    );
  });

  it("has nothing grandfathered that no longer needs it", () => {
    // The list is two entries of applied history, so it should never change. If
    // one stops disagreeing, the entry was edited — which is the thing that must
    // not happen to a landed migration.
    const unnecessary = handStamped.filter((tag) => {
      const e = journal.entries.find((x) => x.tag === tag);
      if (!e) return true;
      const tagMs = tagMillis(tag);
      return tagMs !== null && e.when - tagMs >= 0 && e.when - tagMs < 1000;
    });
    expect(unnecessary, "These no longer disagree with their tag, so either the journal or the list was edited.").toEqual([]);
  });

  it("names every migration either NNNN_ or a UTC timestamp", () => {
    // 0001–0133 are the original sequence; every later tag is YYYYMMDDTHHMMSS,
    // so two sessions writing a migration on the same day cannot take the same
    // number.
    const wrong = journal.entries.map((e) => e.tag).filter((tag) => !/^(\d{4}|\d{8}T\d{6})_[a-z0-9_]+$/.test(tag));
    expect(wrong).toEqual([]);
  });
});
