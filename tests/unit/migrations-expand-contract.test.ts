import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { bundledContracts, destructiveStatements, MARKER } from "../../src/db/migration-contract";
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

// Applied before the rule learned to see these statements (added-NOT-NULL, type
// changes, DROP DEFAULT, new constraints and unique indexes, DROP TRIGGER, enum
// RENAME VALUE). Same reason as above: an applied migration is never edited.
// Each line says why the previous version was fine at the time.
const GRANDFATHERED_WIDENED: Record<string, string> = {
  "0016_ancient_ben_urich": "applied before the widened rule saw: add constraint",
  "0023_unknown_scrambler": "applied before the widened rule saw: add constraint",
  "0033_easy_slayback": "applied before the widened rule saw: add constraint",
  "0035_jittery_the_initiative": "applied before the widened rule saw: add constraint",
  "0052_open_obadiah_stane": "applied before the widened rule saw: create unique index",
  "0054_scoped_roles": "applied before the widened rule saw: alter type rename value",
  "0058_declarations_nullable": "applied before the widened rule saw: drop default",
  "0070_event_categories": "applied before the widened rule saw: add constraint",
  "0082_doi_unique": "applied before the widened rule saw: create unique index",
  "0103_mailchimp_campaigns": "applied before the widened rule saw: create unique index",
  "0105_fee_setting_and_payment_source": "applied before the widened rule saw: drop default",
  "0120_orcid_authentication": "applied before the widened rule saw: create unique index",
  "20260821T100532_journal_issue_builds_one_active": "applied before the widened rule saw: create unique index",
  "20260924T220129_journal_pages_and_articles_share_addresses": "applied before the widened rule saw: drop trigger",
  "20260927T004756_ticket_type_sale_ends": "applied before the widened rule saw: add constraint",
  "20261008T130912_subscription_payment_once_per_invoice": "applied before the widened rule saw: create unique index",
  "20261029T123322_member_merged_into": "applied before the widened rule saw: add constraint",
  "20261122T113120_auth_credentials_one_password": "applied before the widened rule saw: create unique index",
  "20261128T143936_site_folders_system_key": "applied before the widened rule saw: create unique index",
  "20261130T120357_site_pages_system_key": "applied before the widened rule saw: create unique index",
  "20261202T154723_site_pages_wp_post_id": "applied before the widened rule saw: create unique index",
  "20261214T140634_event_tickets_source_ref": "applied before the widened rule saw: create unique index (partial, on a new nullable column)",
};
const isGrandfathered = (tag: string) => GRANDFATHERED.has(tag) || tag in GRANDFATHERED_WIDENED;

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
      .filter((f) => !isGrandfathered(f.tag))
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

  // One positive and one negative per widened pattern group.
  it.each([
    ["add column not null without default", "alter table members add column nick text not null;", "alter table members add column nick text not null default '';"],
    ["alter column type", 'alter table members alter column town type varchar(40);', "alter table members alter column town set default 'x';"],
    ["drop default", "alter table members alter column town drop default;", "alter table members alter column town set default 'x';"],
    ["add constraint", 'alter table members add constraint "chk" check (age > 0);', "alter table members add column age int;"],
    ["create unique index", 'create unique index "u" on members (email);', 'create index "u" on members (email);'],
    ["drop trigger", "drop trigger t on members;", "create trigger t before insert on members for each row execute function f();"],
    ["alter type rename value", "alter type role rename value 'a' to 'b';", "alter type role add value 'b';"],
  ])("flags %s and not its additive twin", (label, bad, ok) => {
    expect(destructiveStatements(bad)).toContain(label);
    expect(destructiveStatements(ok)).not.toContain(label);
  });

  it("does not flag NOT NULL, constraints or indexes on a table created in the same migration", () => {
    const sql =
      'create table "things" ("id" serial primary key, "name" text not null);\n' +
      'alter table "things" add column "slug" text not null;\n' +
      'alter table "things" add constraint "u" unique ("slug");\n' +
      'create unique index "i" on "things" ("name");\n';
    expect(destructiveStatements(sql)).toEqual([]);
  });

  it("refuses a release that bundles a marked contract with an earlier migration on the same table", () => {
    const expand = { tag: "a_expand", sql: 'alter table "members" add column "town_v2" text;' };
    const contract = {
      tag: "b_contract",
      sql: '-- EXPAND-CONTRACT: nothing reads town any more.\nalter table "members" drop column "town";',
    };
    expect(bundledContracts([expand, contract])).toEqual([{ contract: "b_contract", expand: "a_expand", target: "members" }]);
    // The contract alone (its expand shipped in an earlier release), or beside an unrelated migration, is fine.
    expect(bundledContracts([contract])).toEqual([]);
    expect(bundledContracts([{ tag: "a_other", sql: 'alter table "events" add column "x" text;' }, contract])).toEqual([]);
    // A table created in this same release was never seen by the previous image.
    expect(bundledContracts([{ tag: "a_new", sql: 'create table "members" ("id" int);' }, contract])).toEqual([]);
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
    const staleWidened = Object.keys(GRANDFATHERED_WIDENED).filter((tag) => {
      const f = files.find((x) => x.tag === tag);
      return !f || destructiveStatements(f.sql).length === 0;
    });
    expect(staleWidened, "widened-grandfather entries that no longer exist or are no longer flagged").toEqual([]);
  });
});
