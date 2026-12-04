import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// A migration whose tag is in origin/main's journal has been applied — to prod,
// and to every session's database. Drizzle never re-reads an applied entry
// (PgDialect.migrate runs only entries above the created_at high-water mark),
// so editing the file changes the repo and not any database, in silence, and
// the database's rows diverge from what the file claims. Fix-forward is the
// only allowed shape: correct a landed migration with a NEW migration, never
// an edit.
//
// Both sides of the assertion come from real artefacts: origin/main's journal
// names what has landed, and `git diff` against origin/main (working tree
// included, so verify catches it before the commit lands) names what changed.

const REPO = join(import.meta.dirname, "../..");
const MIGRATIONS = "src/db/migrations";

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: REPO, encoding: "utf8" });
}

let landedJournal: { tag: string; when: number }[] | null = null;
let baseRef = "origin/main";
try {
  git("rev-parse", "--quiet", "--verify", "origin/main^{commit}");
  // 🛑 Compare against the MERGE BASE, not origin/main itself. A branch
  // merely BEHIND main (another session landed a migration an hour ago) has
  // that file "missing" relative to main - and diffing against main then
  // reports a landed migration as deleted/re-stamped, with remediation advice
  // that is exactly wrong ("write a NEW migration" when the fix is "merge
  // origin/main"). The merge base is what THIS branch has actually seen;
  // edits to anything landed at that point are what this guard exists for.
  baseRef = git("merge-base", "HEAD", "origin/main").trim();
  const journal = JSON.parse(git("show", `${baseRef}:${MIGRATIONS}/meta/_journal.json`)) as {
    entries: { tag: string; when: number }[];
  };
  landedJournal = journal.entries;
} catch {
  // No origin/main ref here. 🛑 On CI that is a CONFIGURATION ERROR, not a
  // reason to skip: GitHub's fetch-depth:1 checkout has no origin/main unless
  // the workflow fetches it, and a guard that silently skips on CI is the
  // reality-check failure it exists to prevent. The workflow must
  // `git fetch origin main:refs/remotes/origin/main --depth=1` before tests.
  if (process.env.CI) throw new Error("CI checkout has no origin/main — fetch it in the workflow; this guard must not skip on CI.");
}
/**
 * 🛑 Edits allowed by name, each with its reason — the escape hatch for
 * the one legitimate case: a migration that LANDED on main but FAILED on prod
 * before ever applying there, where fix-in-place is safe (dev ledgers never
 * re-read applied content; prod runs only the fixed version) and fix-forward
 * is impossible (the broken file would fail every future deploy first).
 */
const ALLOWED_EDITS = new Set([
  // Never applied on prod: its release failed on a NULL jsonb_set against
  // prod's row shape. Rewritten guarded and idempotent.
  "20260824T210303_drop_advertising_prices_aside",
]);

const landedTags = landedJournal ? new Set(landedJournal.map((e) => e.tag)) : null;

describe("landed migrations are immutable", () => {
  it.skipIf(landedTags === null)("no file whose tag is in the merge-base journal differs from it", () => {
    // The private repo's applied history is hundreds long; a tree cut from it
    // starts at the one baseline (tests/unit/_migration-folders.ts).
    const fromBaseline = /_baseline$/.test(landedJournal![0]?.tag ?? "");
    expect(landedTags!.size).toBeGreaterThan(fromBaseline ? 0 : 100);
    // --no-renames: with rename detection, a renamed migration lists only its
    // NEW path (whose tag is not in the landed set) and the guard would pass.
    // Without it the deleted old path surfaces and its tag matches.
    const changed = git("diff", "--no-renames", "--name-only", baseRef, "--", `${MIGRATIONS}/*.sql`)
      .split("\n")
      .filter(Boolean)
      .map((path) => path.slice(`${MIGRATIONS}/`.length, -".sql".length))
      .filter((tag) => landedTags!.has(tag) && !ALLOWED_EDITS.has(tag));
    // If this fails: that migration has already run against prod, so the edit
    // will never reach any database. Revert it and write a NEW migration
    // (`bun run db:new`) carrying the correction forward.
    expect(changed).toEqual([]);
  });

  it.skipIf(landedJournal === null)("the merge-base journal is a prefix of the working tree's (tag and when)", () => {
    // Closes the rename+journal-edit evasion: renaming a landed migration and
    // updating its journal entry to match dodges the file diff above, but the
    // landed (tag, when) pair then no longer appears here.
    const current = JSON.parse(readFileSync(join(REPO, MIGRATIONS, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
    const byTag = new Map(current.entries.map((e) => [e.tag, e.when]));
    const broken = landedJournal!.filter((e) => byTag.get(e.tag) !== e.when).map((e) => e.tag);
    // A hand-resolved merge that re-stamped main's entry to make room for this
    // branch's: `db:restamp` puts main's back verbatim and moves this branch's.
    if (broken.length > 0) throw new Error(`Landed journal entries missing or re-stamped:\n  ${broken.join("\n  ")}\nrun: bun run db:restamp`);
  });

  // 🛑 THE CASE EVERY OTHER CHECK PASSES. A merge of main resolved by slotting
  // this branch's entry in BEFORE main's newer one (and renumbering idx) leaves a
  // journal that is monotonic, complete and keeps every landed (tag, when) — and
  // the branch's migration then sits below a `when` production has already
  // applied, so it never runs there. Measured against the merge base like
  // everything above, so a branch merely BEHIND main is not accused: before the
  // merge, main's newer entries are not in the merge base; after it, they are,
  // and this bites.
  it.skipIf(landedJournal === null)("this branch's own entries all run after every landed one", () => {
    const current = JSON.parse(readFileSync(join(REPO, MIGRATIONS, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
    const landedTagSet = new Set(landedJournal!.map((e) => e.tag));
    const newest = landedJournal!.reduce((a, b) => (b.when > a.when ? b : a));
    const below = current.entries
      .filter((e) => !landedTagSet.has(e.tag) && e.when <= newest.when)
      .map((e) => `${e.tag} (when ${e.when}) is at or below ${newest.tag} (when ${newest.when})`);
    if (below.length > 0) {
      throw new Error(`This branch's migrations would be skipped on production, which has already applied a later one:\n  ${below.join("\n  ")}\nrun: bun run db:restamp`);
    }
  });
});
