import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { HISTORY, MIGRATION_FOLDERS } from "./_migration-folders";

// EXPAND/CONTRACT: a migration must leave the PREVIOUS app version working.
//
// This is what makes a rollback possible at all. The box keeps the last few
// image tags on purpose, so rolling the CODE back is a restart — but the
// migration has already run and most migrations cannot be reversed. A
// down-migration would not help either: one that has never been executed is
// fiction, and the moment you need it is the worst moment to find that out.
//
// So the rule is not "be able to undo it", it is "never need to". Additive
// changes in one deploy; a destructive change split across two, with a release
// in between that no longer depends on the thing being removed:
//
//   deploy 1  add the new column, write to both, read the old one
//   deploy 2  read the new one
//   deploy 3  drop the old column
//
// The deploy order makes this load-bearing rather than theoretical.
// deploy/deploy-steps.sh runs migrations FIRST and restarts the app afterwards,
// so between the two the OLD code is serving the NEW schema — and if the deploy
// then fails its health check, the old image is what gets restarted, against
// that same new schema. Both of those are only safe because a migration must
// leave the previous version working. That is what expand/contract buys.
//
// A destructive migration is not forbidden. It has to SAY why it is safe, in the
// file, where whoever is staring at a broken deploy will find it.

/** Statements that can break the previously-deployed version. Matched with SQL
 *  comments stripped, because this repo's migrations carry long prose headers
 *  and one that DISCUSSES dropping a column must not read as one that does. */
const DESTRUCTIVE = /\b(drop\s+(column|table|type|constraint)|rename\s+(column|to)|set\s+not\s+null)\b/gi;

/** The marker that makes a destructive migration deliberate rather than
 *  accidental. It must be followed by an actual reason ON THE SAME LINE.
 *
 *  🛑 `[ \t]`, never `\s`. `\s` matches a NEWLINE, so `\s*\S+` walks past the
 *  end of an empty marker and matches the first word of the SQL underneath:
 *  "-- EXPAND-CONTRACT:" followed by `alter table ... drop column` would satisfy
 *  the rule completely. The assertion below checks the pattern against a
 *  string shaped like a file, with the SQL on the line after the marker. */
const MARKER = /--[ \t]*EXPAND-CONTRACT:[ \t]*\S+/;

// Written before this rule existed and already applied to
// production, so they cannot be edited — the file's hash is what drizzle records
// in its ledger, and rewriting one to add a comment would not re-run it but
// WOULD make every later comparison lie. Pinned as a literal list so a NEW
// destructive migration can never quietly join them.
const GRANDFATHERED = new Set([
  "0003_chief_blue_shield",
  "0009_reshape_accreditation",
  "0039_chilly_lightspeed",
  "0040_vengeful_maverick",
  "0074_institution_delete_restrict",
  "0076_event_category_delete_restrict",
  "0080_member_work_axes",
  "0090_usage_pageviews_fulltext",
  "0093_person_tags",
  "0111_member_town",
  "0124_drop_never_auto_archive",
]);

const stripComments = (sql: string) => sql.replace(/--.*$/gm, "");

function destructiveStatements(sql: string): string[] {
  return [...new Set((stripComments(sql).match(DESTRUCTIVE) ?? []).map((m) => m.replace(/\s+/g, " ").toLowerCase()))];
}

const read = (dir: string) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .map((f) => ({ tag: f.slice(0, -".sql".length), sql: readFileSync(join(dir, f), "utf8") }));

describe.each(MIGRATION_FOLDERS)("migrations in $name leave the previous version working", ({ dir, fromBaseline }) => {
  const files = read(dir);

  it("reads the migrations at all, so an empty scan can't pass everything", () => {
    expect(files.length).toBeGreaterThan(fromBaseline ? 0 : 100);
  });

  it("makes every destructive migration say why the previous version survives", () => {
    const offenders = files
      .filter((f) => !GRANDFATHERED.has(f.tag))
      .map((f) => ({ tag: f.tag, hits: destructiveStatements(f.sql), marked: MARKER.test(f.sql) }))
      .filter((f) => f.hits.length > 0 && !f.marked)
      .map((f) => `${f.tag}.sql — ${f.hits.join(", ")}`);

    // If this fails: the migration removes or narrows something the currently
    // deployed version may still be using, so a rollback to that version breaks.
    // Either split it (add now, drop in a later deploy once nothing reads it), or
    // if the previous version genuinely cannot touch it, say so in the file:
    //
    //   -- EXPAND-CONTRACT: nothing reads this column; added and unused in 0131.
    expect(offenders).toEqual([]);
  });
});

describe("the expand/contract detector", () => {
  it("detects destructive SQL and not prose about it — the canary", () => {
    // A regex that matched nothing would pass every folder above silently.
    expect(destructiveStatements("alter table members drop column nickname;")).toEqual(["drop column"]);
    expect(destructiveStatements("alter table members alter column town set not null;")).toEqual(["set not null"]);
    // ...and does NOT fire on prose: a migration's header discussing a drop at
    // length must not trip the rule.
    expect(destructiveStatements("-- we should drop column foo one day\nselect 1;")).toEqual([]);
  });

  it.runIf(HISTORY)("detects it where it is known to be in the applied history", () => {
    // Both sides from the real files: a migration that genuinely drops a column.
    const drops = read(HISTORY!.dir).find((f) => f.tag === "0124_drop_never_auto_archive");
    expect(drops, "0124 should still exist").toBeTruthy();
    expect(destructiveStatements(drops!.sql)).toContain("drop column");
  });

  it("does not let the marker be an empty gesture", () => {
    // Shaped like a FILE, with the SQL on the next line. Against a bare string
    // with nothing after the colon, a pattern that matches the first word of the
    // statement below would still pass.
    const empty = "-- EXPAND-CONTRACT:\nalter table members drop column nickname;\n";
    const reasoned = "-- EXPAND-CONTRACT: nothing reads it; added unused in 0131.\nalter table members drop column nickname;\n";
    expect(MARKER.test(empty), "an empty marker must not satisfy the rule").toBe(false);
    expect(MARKER.test(reasoned)).toBe(true);
    // And the whole rule, end to end, on the same two strings. "Offender" is
    // destructive AND unmarked — both are, so the marker is the only difference.
    const isOffender = (sql: string) => destructiveStatements(sql).length > 0 && !MARKER.test(sql);
    expect(isOffender(empty), "an empty marker leaves it an offender").toBe(true);
    expect(isOffender(reasoned), "a reasoned marker clears it").toBe(false);
  });

  it.runIf(HISTORY)("keeps the grandfather list honest", () => {
    // Every entry must still be a real migration of the applied history that is
    // still destructive. An entry that no longer matches is a licence nobody is
    // using, and the next person would read it as precedent. (A tree that
    // starts at the baseline has none of them, and needs none.)
    const files = read(HISTORY!.dir);
    const stale = [...GRANDFATHERED].filter((tag) => {
      const f = files.find((x) => x.tag === tag);
      return !f || destructiveStatements(f.sql).length === 0;
    });
    expect(stale, "grandfathered migrations that no longer exist or are no longer destructive").toEqual([]);
  });
});
