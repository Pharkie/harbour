import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  destructiveStatements,
  MARKER,
  markerProblem,
  parseServed,
  releaseRefusals,
  reliesOn,
  type Served,
} from "../../src/db/migration-contract";
import { MIGRATION_FOLDERS } from "./_migration-folders";

// EXPAND/CONTRACT: a migration must leave the PREVIOUS app version working.
//
// This is what makes a rollback possible at all. The box keeps the last few
// image tags on purpose, so rolling the CODE back is a restart, but the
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
//   deploy 3  drop the old column, marked `relies-on <deploy 2's commit>`
//
// The deploy order makes this load-bearing rather than theoretical.
// deploy/deploy-steps.sh runs migrations FIRST and restarts the app afterwards,
// so between the two the OLD code is serving the NEW schema, and if the deploy
// then fails its health check, the old image is what gets restarted, against
// that same new schema.
//
// This test holds the per-MIGRATION half: a destructive migration says why the
// previous version survives, and a contract names the commit it relies on. The
// per-RELEASE half (that commit is in the image serving) is decided on the box,
// by scripts/ops/check-migration-ledger.ts --release; its logic is tested here.

// Already applied, so never edited (the file's hash is what drizzle records).
// Only migrations in this tree: an entry for a file no folder here holds could
// never be checked, and would read as precedent.
const GRANDFATHERED: Record<string, string> = {
  "20261214T140634_event_tickets_source_ref": "applied before the widened rule saw: create unique index (partial, on a new nullable column)",
};

const read = (dir: string) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .map((f) => ({ tag: f.slice(0, -".sql".length), sql: readFileSync(join(dir, f), "utf8") }));

const ROOT = join(import.meta.dirname, "../..");
const git = (...args: string[]) => spawnSync("git", ["-C", ROOT, ...args], { encoding: "utf8" });
const HAS_GIT = git("rev-parse", "--verify", "HEAD").status === 0;

describe.each(MIGRATION_FOLDERS)("migrations in $name leave the previous version working", ({ dir, fromBaseline }) => {
  const files = read(dir);

  it("reads the migrations at all, so an empty scan can't pass everything", () => {
    expect(files.length).toBeGreaterThan(fromBaseline ? 0 : 100);
  });

  it("makes every destructive migration say why the previous version survives, and every contract what it relies on", () => {
    const offenders = files
      .filter((f) => !(f.tag in GRANDFATHERED))
      .map((f) => ({ tag: f.tag, problem: markerProblem(f.sql) }))
      .filter((f) => f.problem !== null)
      .map((f) => `${f.tag}.sql: ${f.problem}`);

    // If this fails: the migration removes or narrows something the currently
    // deployed version may still be using, so a rollback to that version breaks.
    // Split it (add now, drop in a later release once nothing reads it), then:
    //
    //   -- EXPAND-CONTRACT: relies-on 1a2b3c4 the code stopped reading town in 1a2b3c4.
    //
    // or, for a narrowing the previous version cannot trip over:
    //
    //   -- EXPAND-CONTRACT: the column is new and nothing writes it yet.
    expect(offenders).toEqual([]);
  });

  it.runIf(HAS_GIT)("names only relies-on commits this repo already holds", () => {
    // A typo'd or unmerged commit would refuse every release until someone noticed.
    const missing = files.flatMap((f) =>
      reliesOn(f.sql)
        .filter((c) => git("merge-base", "--is-ancestor", c, "HEAD").status !== 0)
        .map((c) => `${f.tag}: ${c}`),
    );
    expect(missing).toEqual([]);
  });

  it("keeps the grandfather list honest", () => {
    // Every entry must be a migration of a folder read here that would still
    // fail without it. One that no longer does is a licence nobody is using.
    const tags = new Map(MIGRATION_FOLDERS.flatMap((f) => read(f.dir)).map((f) => [f.tag, f.sql]));
    const stale = Object.keys(GRANDFATHERED).filter((tag) => !tags.has(tag) || markerProblem(tags.get(tag)!) === null);
    expect(stale, "grandfathered migrations that no longer exist here or no longer need it").toEqual([]);
  });
});

describe("the expand/contract detector", () => {
  it("detects destructive SQL and not prose about it: the canary", () => {
    // A regex that matched nothing would pass every folder above silently.
    expect(destructiveStatements("alter table members drop column nickname;")).toEqual(["drop column"]);
    expect(destructiveStatements("alter table members alter column town set not null;")).toEqual(["set not null"]);
    expect(destructiveStatements("-- we should drop column foo one day\nselect 1;")).toEqual([]);
  });

  it("does not let the marker be an empty gesture", () => {
    // Shaped like a FILE, with the SQL on the next line. Against a bare string
    // with nothing after the colon, a pattern that matches the first word of the
    // statement below would still pass.
    const empty = "-- EXPAND-CONTRACT:\nalter table members alter column town type text;\n";
    const reasoned = "-- EXPAND-CONTRACT: nothing reads town yet.\nalter table members alter column town type text;\n";
    expect(MARKER.test(empty), "an empty marker must not satisfy the rule").toBe(false);
    expect(markerProblem(empty)).toMatch(/^unmarked/);
    expect(markerProblem(reasoned)).toBeNull();
    // A relies-on with no reason after the commit is no marker of a contract either.
    expect(reliesOn("-- EXPAND-CONTRACT: relies-on 1a2b3c4\nalter table m drop column x;")).toEqual([]);
  });

  // One positive and one negative per pattern group.
  it.each([
    ["add column not null without default", "alter table members add column nick text not null;", "alter table members add column nick text not null default '';"],
    ["add column not null without default", 'alter table members add "nick" text not null;', 'alter table members add "nick" text;'],
    ["alter column type", "alter table members alter column town type varchar(40);", "alter table members alter column town set default 'x';"],
    ["alter column type", 'alter table members alter "town" type varchar(40);', 'alter table members alter "town" set default \'x\';'],
    ["drop default", "alter table members alter column town drop default;", "alter table members alter column town set default 'x';"],
    ["drop default", 'alter table members alter "town" drop default;', "alter table members alter column town drop not null;"],
    ["add constraint", 'alter table members add constraint "chk" check (age > 0);', "alter table members add column age int;"],
    ["add constraint", 'alter table members add unique ("email");', 'alter table members add column "email2" text unique;'],
    ["add constraint", "alter table members add check (age > 0);", "alter table members add column age int check (age > 0);"],
    ["add constraint", "alter table members add primary key (id);", "alter table members add column id2 int;"],
    ["create unique index", 'create unique index "u" on members (email);', 'create index "u" on members (email);'],
    ["drop column", 'alter table members drop "nick";', 'alter table members drop constraint "c";'],
    ["drop column", 'alter table members drop if exists "nick";', 'alter table members add "nick" text;'],
    ["rename column", 'alter table members rename "a" to "b";', 'alter table members add "a" text;'],
    ["rename constraint", 'alter table members rename constraint "a" to "b";', 'alter table members add "a" text;'],
    ["rename value", "alter type role rename value 'a' to 'b';", "alter type role add value 'b';"],
    ["drop trigger", "drop trigger t on members;", "create trigger t before insert on members for each row execute function f();"],
    ["drop identity", "alter table members alter column id drop identity;", "alter table members alter column id add generated always as identity;"],
    ["drop sequence", "drop sequence s;", "create sequence s;"],
    ["drop schema", "drop schema audit cascade;", "create schema audit;"],
    ["drop policy", "drop policy p on members;", "create policy p on members using (true);"],
  ])("flags %s and not its additive twin", (label, bad, ok) => {
    expect(destructiveStatements(bad)).toContain(label);
    expect(destructiveStatements(ok)).not.toContain(label);
  });

  it("does not flag NOT NULL, constraints or indexes on a table created in the same migration", () => {
    const sql =
      'create table "things" ("id" serial primary key, "name" text not null);\n' +
      'alter table "things" add column "slug" text not null;\n' +
      'alter table "things" add constraint "u" unique ("slug");\n' +
      'create unique index "i" on "public"."things" ("name");\n';
    expect(destructiveStatements(sql)).toEqual([]);
  });

  it("does not exempt CREATE TABLE IF NOT EXISTS, or a same-named table in another schema", () => {
    // IF NOT EXISTS may find the table already there, with old code using it.
    expect(destructiveStatements('create table if not exists "things" ("id" int);\nalter table "things" add unique ("id");')).toContain("add constraint");
    expect(destructiveStatements('create table "audit"."members" ("id" int);\nalter table "members" add unique ("id");')).toContain("add constraint");
    expect(destructiveStatements('create table "audit"."members" ("id" int);\nalter table "audit"."members" add unique ("id");')).toEqual([]);
  });

  it("lets a narrowing pass on a plain reason, and asks a contract for the commit it relies on", () => {
    const narrowing = "-- EXPAND-CONTRACT: the column is new and nothing writes it yet.\nalter table members add unique (handle);";
    const contract = "-- EXPAND-CONTRACT: nothing reads town any more.\nalter table members drop column town;";
    const relies = "-- EXPAND-CONTRACT: relies-on 1a2b3c4 the code stopped reading town there.\nalter table members drop column town;";
    expect(markerProblem(narrowing)).toBeNull();
    expect(markerProblem(contract)).toMatch(/no relies-on commit: drop column/);
    expect(markerProblem(relies)).toBeNull();
    expect(reliesOn(relies)).toEqual(["1a2b3c4"]);
  });
});

describe("the release check, against the image the box serves", () => {
  const STOPPED = "1a2b3c4d5e6f708192a3b4c5d6e7f80910a1b2c3"; // the "stop reading town" commit
  const OLDER = "0000000000000000000000000000000000000001";
  const drop = {
    tag: "20270101T000000_drop_town",
    sql: `-- EXPAND-CONTRACT: relies-on ${STOPPED.slice(0, 7)} the code stopped reading town there.\nalter table "members" drop column "town";`,
  };
  const serving = (...commits: string[]): Served => ({ kind: "commits", commits });

  it("refuses the usual bundle: a code-only change and the drop it allows, in one release", () => {
    // The box still serves the image before STOPPED, which reads town.
    expect(releaseRefusals([drop], serving(OLDER))).toEqual([
      { tag: drop.tag, reason: `it relies on commit ${STOPPED.slice(0, 7)}, which the image the box serves does not contain` },
    ]);
  });

  it("lets the drop through once the image serving holds the commit", () => {
    expect(releaseRefusals([drop], serving(STOPPED, OLDER))).toEqual([]);
  });

  it("refuses after a rollback, when the image serving is older again", () => {
    // Released with STOPPED, smoke failed, rolled back: the box serves OLDER.
    expect(releaseRefusals([drop], serving(OLDER))).toHaveLength(1);
  });

  it("passes additive and narrowing migrations with no relies-on at all", () => {
    const additive = { tag: "a", sql: 'alter table "members" add column "town_v2" text references "towns"("id");' };
    const narrowing = { tag: "b", sql: '-- EXPAND-CONTRACT: new column, nothing writes it.\ncreate unique index "u" on "members" ("town_v2");' };
    expect(releaseRefusals([additive, narrowing], serving(OLDER))).toEqual([]);
    expect(releaseRefusals([additive, narrowing], { kind: "unknown", why: "x" })).toEqual([]);
  });

  it("refuses a contract that names no commit, and a relies-on it cannot check", () => {
    const bare = { tag: "c", sql: "-- EXPAND-CONTRACT: trust me.\nalter table members drop column town;" };
    expect(releaseRefusals([bare], { kind: "none" })[0]!.reason).toMatch(/names no relies-on commit/);
    expect(releaseRefusals([drop], { kind: "unknown", why: "could not fetch" })[0]!.reason).toMatch(/cannot be told: could not fetch/);
  });

  it("passes a contract when nothing is serving, as there is nothing to roll back to", () => {
    expect(releaseRefusals([drop], { kind: "none" })).toEqual([]);
  });

  it("lets an operator through by the migration's tag, and only that one", () => {
    const other = { ...drop, tag: "20270101T000001_drop_more" };
    expect(releaseRefusals([drop, other], serving(OLDER), new Set([drop.tag])).map((r) => r.tag)).toEqual([other.tag]);
  });

  it("reads the box's list", () => {
    expect(parseServed("none\n")).toEqual({ kind: "none" });
    expect(parseServed("unknown: no tag\n")).toEqual({ kind: "unknown", why: "no tag" });
    expect(parseServed("").kind).toBe("unknown");
    expect(parseServed(`${STOPPED}\n${OLDER}\n`)).toEqual(serving(STOPPED, OLDER));
    expect(parseServed(`${STOPPED}\nfatal: bad object\n`).kind).toBe("unknown");
  });
});
