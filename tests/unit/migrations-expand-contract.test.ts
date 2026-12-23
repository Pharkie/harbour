import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { destructiveStatements, MARKER, markerProblem } from "../../src/db/migration-contract";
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
//   deploy 3  drop the old column, marked `-- EXPAND-CONTRACT: <reason>`
//
// The deploy order makes this load-bearing rather than theoretical.
// deploy/deploy-steps.sh runs migrations FIRST and restarts the app afterwards,
// so between the two the OLD code is serving the NEW schema, and if the deploy
// then fails its health check, the old image is what gets restarted, against
// that same new schema.
//
// This test holds the per-MIGRATION rule. It cannot see a release: a contract
// and the code change it relies on, merged the same day, ship together in one
// release unless the author keeps them apart.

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

describe.each(MIGRATION_FOLDERS)("migrations in $name leave the previous version working", ({ dir, fromBaseline }) => {
  const files = read(dir);

  it("reads the migrations at all, so an empty scan can't pass everything", () => {
    expect(files.length).toBeGreaterThan(fromBaseline ? 0 : 100);
  });

  it("makes every destructive migration say why the previous version survives", () => {
    const offenders = files
      .filter((f) => !(f.tag in GRANDFATHERED))
      .map((f) => ({ tag: f.tag, problem: markerProblem(f.sql) }))
      .filter((f) => f.problem !== null)
      .map((f) => `${f.tag}.sql: ${f.problem}`);

    // If this fails: the migration removes or narrows something the currently
    // deployed version may still be using, so a rollback to that version breaks.
    // Split it (add now, drop in a later release once nothing reads it), or if
    // the previous version genuinely cannot touch it, say so in the file:
    //
    //   -- EXPAND-CONTRACT: nothing reads this column; the release before stopped.
    expect(offenders).toEqual([]);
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
    expect(markerProblem(empty)).toBe("alter column type");
    expect(markerProblem(reasoned)).toBeNull();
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
    // A unique constraint or index the previous version's ON CONFLICT upserts name.
    ["drop constraint", 'alter table members drop constraint "members_email_unique";', 'alter table members add column "x" text;'],
    ["drop index", 'drop index "members_email_idx";', 'create index "members_email_idx" on members (email);'],
    ["rename to", 'alter table "members" rename to "people";', 'alter index "members_email_idx" rename to "people_email_idx";'],
    ["drop view", "drop view v;", "drop view if exists v;\ncreate view v as select 1;"],
    ["drop function", "drop function f(int);", "drop function if exists f(int);\ncreate or replace function f(int) returns int as $$ select 1 $$ language sql;"],
    ["drop trigger", "drop trigger if exists t on members;", "drop trigger if exists t on members;\ncreate trigger t before insert on members for each row execute function f();"],
    // Only an EXACT re-creation, after the drop, keeps the object.
    ["drop function", "drop function f(int);\ncreate function f(text, text) returns int as $$ select 1 $$ language sql;", "drop function f(int);\ncreate function f(int) returns int as $$ select 1 $$ language sql;"],
    ["drop trigger", "drop trigger t on members;\ncreate trigger t before insert on people for each row execute function f();", "drop trigger t on members;\ncreate trigger t before insert on members for each row execute function f();"],
    ["drop view", "create or replace view v as select 1;\ndrop view v;", "drop view v;\ncreate or replace view v as select 1;"],
    ["drop view", "drop view a, b;\ncreate view a as select 1;", "drop view a, b;\ncreate view a as select 1;\ncreate view b as select 2;"],
    ["set schema", "alter table members set schema archive;", "alter table members set default 'x';"],
    ["drop extension", "drop extension citext;", "create extension if not exists citext;"],
    ["drop domain", "drop domain email;", "create domain email as text;"],
    ["drop procedure", "drop procedure p();", "create procedure p() language sql as $$ select 1 $$;"],
    ["drop rule", "drop rule r on members;", "create rule r as on insert to members do nothing;"],
    ["enable row level security", "alter table members enable row level security;", "alter table members disable row level security;"],
    ["revoke", "revoke select on members from app;", "grant select on members to app;"],
    ["dynamic sql", "DO $$ BEGIN EXECUTE format('alter table %I drop column x', t); END $$;", "create trigger t before insert on members for each row execute function f();"],
  ])("flags %s and not its additive twin", (label, bad, ok) => {
    expect(destructiveStatements(bad)).toContain(label);
    expect(destructiveStatements(ok)).not.toContain(label);
  });

  it.each([
    ["drop view", "drop view v, β; create view v as select 1;"],
    ["drop view", "drop view v, vβ; create view v as select 1;"],
    ["drop view", "drop view v; create view vβ as select 1;"],
    ["drop view", "drop view v; create view v .other as select 1;"],
    ["drop view", "drop view v; create view v /* schema */ . other as select 1;"],
    ["drop materialized view", "drop materialized view β;"],
    ["drop function", "drop function f(int), β(int); create function f(int) returns int as $$ select 1 $$ language sql;"],
    ["drop trigger", "drop trigger tβ on members;"],
    ["drop trigger", "drop trigger β on members;"],
    ["drop trigger", "drop trigger t on membersβ; create trigger t before insert on members for each row execute function f();"],
    ["drop trigger", "drop trigger t on β.members;"],
    ["drop trigger", "drop trigger t on members; create trigger tβ before insert on members for each row execute function f();"],
    ["drop trigger", "drop trigger t on members; create trigger t before insert on membersβ for each row execute function f();"],
    ["drop trigger", "drop trigger t on members; create trigger t before insert on members .other for each row execute function f();"],
    ["drop trigger", "drop trigger t on members; create trigger t before insert on members.other for each row execute function f();"],
    ["drop trigger", 'drop trigger t on members; create trigger t before update of "a on members b" on people for each row execute function f();'],
  ])("flags %s when an object cannot be identified exactly", (label, sql) => {
    expect(markerProblem(sql)).toBe(label);
  });

  it.each([
    "drop view if exists v restrict; create view v as select 1;",
    "drop materialized view v restrict; create materialized view v as select 1;",
    "drop function f (int) restrict; create function f(int) returns int as $$ select 1 $$ language sql;",
    "drop view v, w restrict; create view v as select 1; create view w as select 2;",
    "drop trigger if exists t on members restrict; create trigger t before insert on members for each row execute function f();",
    'drop trigger "t" on "public"."members" restrict; create or replace trigger "t" before insert on "public"."members" for each row execute function f();',
    'drop trigger "tβ" on "audit"."members"; create constraint trigger "tβ" after insert on "audit"."members" for each row execute function f();',
    'drop trigger t on people; create trigger t before update of "a on members b" on people for each row execute function f();',
  ])("accepts a re-created object with a DROP modifier: %s", (sql) => {
    expect(markerProblem(sql)).toBeNull();
  });

  it.each([
    ["drop view", "drop view if exists v cascade; create view v as select 1;"],
    ["drop materialized view", "drop materialized view v cascade; create materialized view v as select 1;"],
    ["drop function", "drop function f(int) cascade; create function f(int) returns int as $$ select 1 $$ language sql;"],
    ["drop view", "drop view v, w cascade; create view v as select 1; create view w as select 2;"],
    ["drop trigger", "drop trigger if exists t on members cascade; create trigger t before insert on members for each row execute function f();"],
  ])("flags %s with CASCADE even when all named objects are re-created", (label, sql) => {
    expect(markerProblem(sql)).toBe(label);
  });

  it("compares complete function signatures containing type modifiers", () => {
    const drop = "drop function f(numeric(10, 2), varchar(255), int) restrict;";
    expect(markerProblem(drop + "create function f(numeric(10,2), varchar(255), int) returns int as $$ select 1 $$ language sql;")).toBeNull();
    expect(markerProblem(drop + "create function f(numeric(10,2), varchar(255), text) returns int as $$ select 1 $$ language sql;")).toBe("drop function");
    expect(markerProblem(drop + "create function f(numeric(10,2), varchar(255)) returns int as $$ select 1 $$ language sql;")).toBe("drop function");
    expect(markerProblem("drop function f(numeric(10,2)), g(varchar(255)) restrict;" +
      "create function f(numeric(10,2)) returns int as $$ select 1 $$ language sql;" +
      "create function g(varchar(255)) returns int as $$ select 1 $$ language sql;")).toBeNull();
  });

  it("sees the keyword-less forms inside a DO block and after a block comment", () => {
    expect(destructiveStatements('DO $$ BEGIN ALTER TABLE members DROP "town"; END $$;')).toContain("drop column");
    expect(destructiveStatements('/* tidy */ ALTER TABLE members RENAME "a" TO "b";')).toContain("rename column");
    expect(destructiveStatements('DO $$ BEGIN ALTER TABLE members ALTER "town" DROP DEFAULT; END $$;')).toContain("drop default");
    expect(destructiveStatements("alter table members alter column town SET /**/ NOT NULL;")).toContain("set not null");
    expect(destructiveStatements("/* alter table members drop column town; */ select 1;")).toEqual([]);
  });

  it("reads every ALTER TABLE in a statement, and is not fooled by quotes", () => {
    expect(destructiveStatements('DO $$ BEGIN IF x THEN ALTER TABLE a ADD "x" text ELSE ALTER TABLE b DROP "y" END IF END $$;')).toContain("drop column");
    // A `--` inside a string is no comment, and an apostrophe in a comment opens no string.
    expect(destructiveStatements("alter table m add column a text default '--', drop column b;")).toContain("drop column");
    expect(destructiveStatements("-- we don't need it\nalter table m drop column x; -- it's fine")).toContain("drop column");
    expect(destructiveStatements("select 'drop column x; set not null';")).toEqual([]);
  });

  it("does not flag NOT NULL, constraints or indexes on a table created in the same migration", () => {
    const sql =
      'create table "things" ("id" serial primary key, "name" text not null);\n' +
      'alter table "things" add column "slug" text not null;\n' +
      'alter table "things" alter column "name" set not null;\n' +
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
});
