import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// resetDb() DELETES from the tables that hold rows, because truncating costs
// ~150 ms a reset (see the comment on resetDb). That is only equivalent to
// truncating everything with `restart identity` while three things stay true of
// the schema, and all three are the sort of thing a migration adds
// without anyone thinking about the test harness. So assert them here rather
// than discover them as a test that passes alone and fails after its neighbour.
//
// 🛑 IF YOU ARE HERE BECAUSE ONE OF THESE WENT RED, READ THIS FIRST. You almost
// certainly just added a migration, and the migration is probably fine. What is
// not fine is deleting the assertion: that silently restores the cross-test
// state leakage this guard exists to prevent, and it resurfaces later, somewhere
// else, as a test that passes alone and fails after its neighbour. Those cost
// days. The honest fixes are in the failure message of whichever test failed.
const hasDb = await testDbAvailable();

/** Spelled into every failure so nobody has to find this file's comments, or
 *  the conversation that produced them, to know what to do next. */
const WHY = (problem: string, fix: string) =>
  `${problem}\n\n` +
  `resetDb() DELETES from the tables that currently hold rows instead of\n` +
  `truncating, which roughly halves the integration suite. This guard asserts the\n` +
  `schema facts that make that EXACTLY equivalent to truncating everything.\n\n` +
  `Honest fixes:\n${fix}\n\n` +
  `🛑 NOT a fix: deleting this assertion. It reintroduces state leaking between\n` +
  `tests, which surfaces later and elsewhere as a test that passes alone and\n` +
  `fails after its neighbour. See the comment on resetDb in helpers.ts.`;

describe.skipIf(!hasDb)("resetDb's equivalence preconditions (integration)", () => {
  beforeAll(async () => resetDb());

  it("the schema has no sequences, so `restart identity` has nothing to restart", async () => {
    const db = await getTestDb();
    // A delete leaves a sequence where it was, so it keeps counting across
    // tests, and an id a test asserts on then drifts with execution order.
    const rows = await db.execute<{ sequence_name: string }>(
      sql`select sequence_name from information_schema.sequences where sequence_schema = 'public'`,
    );
    expect(
      rows.map((r) => r.sequence_name),
      WHY(
        `A migration added ${rows.length} sequence(s) to the public schema.`,
        `  - make resetDb sequence-aware: restart every sequence that has advanced\n` +
          `    (last_value <> initial) after the deletes; or\n` +
          `  - establish no test reads the sequence's values, and narrow this\n` +
          `    assertion to exclude it, with the reason written down.`,
      ),
    ).toEqual([]);
  });

  it("the schema has no serial or identity columns", async () => {
    const db = await getTestDb();
    const rows = await db.execute<{ col: string }>(
      sql`select table_name || '.' || column_name as col
          from information_schema.columns
          where table_schema = 'public'
            and (column_default like 'nextval%' or is_identity = 'YES')`,
    );
    expect(
      rows.map((r) => r.col),
      WHY(
        `A migration added ${rows.length} serial/identity column(s).`,
        `  - prefer uuid/text ids, as the rest of this schema does — that is why\n` +
          `    there were none until now; or\n` +
          `  - make resetDb sequence-aware (see the sequences test's message).`,
      ),
    ).toEqual([]);
  });

  it("no delete or truncate trigger can leave state behind after a reset", async () => {
    const db = await getTestDb();
    // tgtype bit 3 (8) is DELETE and bit 5 (32) is TRUNCATE. A delete trigger
    // would fire on every reset, between tests, writing or refusing whatever it
    // does; a truncate trigger would stop firing, silently changing what the
    // suite covers.
    // The member erasure trigger only updates event_proposals, a child
    // already emptied before members. Its transaction lock ends with reset.
    // Check the exact reviewed body too, so a later replacement is caught.
    const migration = readFileSync(new URL("../../src/db/migrations/20261217T112448_proposal_reassigned_address.sql", import.meta.url), "utf8");
    const body = migration.split("create function hold_guest_proposals_on_erasure()")[1]!.split("$$")[1]!;
    const rows = await db.execute<{ tgname: string }>(
      sql`select t.tgname
          from pg_trigger t
          join pg_class c on c.oid = t.tgrelid
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and not t.tgisinternal and (t.tgtype & 40) > 0
            and not (c.relname = 'members' and t.tgname = 'members_hold_guest_proposals'
              and t.tgtype = 11 and t.tgfoid = 'public.hold_guest_proposals_on_erasure()'::regprocedure
              and (select prosrc from pg_proc where oid = t.tgfoid) = ${body})`,
    );
    expect(
      rows.map((r) => r.tgname),
      WHY(
        `A migration added ${rows.length} ON DELETE or ON TRUNCATE trigger(s).`,
        `  - disable it for the reset: \`alter table … disable trigger …\` around the\n` +
          `    delete in resetDb's block, or truncate that one table instead; or\n` +
          `  - if it changes nothing a test reads, narrow this assertion to exclude\n` +
          `    it, with the reason written down.`,
      ),
    ).toEqual([]);
  });

  it("leaves every table empty after a test dirties a widely-referenced one", async () => {
    const db = await getTestDb();
    // `members` is referenced by much of the schema, so it exercises the real
    // path: the probe must SEE it, and the children-first order must let the
    // delete through every foreign key that points at it.
    // Deliberately not app_settings — resetDb restores that row on purpose, so
    // dirtying it would prove nothing.
    const schema = await import("../../src/db/schema/index.js");
    await db.insert(schema.members).values({
      id: "00000000-0000-0000-0000-0000000000e1",
      email: "reset-equivalence@example.com",
      firstName: "Reset",
      lastName: "Equivalence",
    });

    await resetDb();

    const tables = await db.execute<{ tablename: string }>(
      sql`select tablename from pg_tables where schemaname = 'public' and tablename <> '__drizzle_migrations'`,
    );
    const names = tables.map((r) => r.tablename);
    expect(names.length).toBeGreaterThan(0);

    const probe = names.map((t) => `(select '${t}' as t from "${t}" limit 1)`).join(" union all ");
    const nonEmpty = await db.execute<{ t: string }>(sql.raw(probe));
    // app_settings is deliberately restored by resetDb — production always has
    // exactly one row and services read it. Everything else must be empty.
    expect(nonEmpty.map((r) => r.t).filter((t) => t !== "app_settings")).toEqual([]);
  });
});
