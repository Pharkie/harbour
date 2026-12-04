import { QueryBuilder } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { members } from "../../src/db/schema/index.js";
import { onCommitteeSql } from "../../src/services/people-facets.js";
import { heldRoles } from "../../src/services/staff-roles.js";

// The column expressions that carry a correlated subquery, rendered in the one
// shape of select that strips table names: a select from `members` alone. There
// drizzle prints a selected `sql`'s own columns bare, and a bare `id` inside
// the subquery binds to the inner table before `members`. Each expression keeps
// its subquery in a nested `sql`, so every column stays qualified.

const qb = new QueryBuilder();

/** Quoted names with no table before them and no column after them. In these
 *  selects only a table name in a `from` or `join` may stand alone. */
function bareNames(text: string): string[] {
  return [...text.matchAll(/(?<![."\w])"([^"]+)"(?!\.)/g)].map((m) => m[1]!);
}

describe("correlated subqueries in a select from members alone", () => {
  it("heldRoles compares member_roles to members by name", () => {
    const { sql } = qb.select({ held: heldRoles }).from(members).toSQL();
    expect(sql).toContain(`where "member_roles"."member_id" = "members"."id"`);
    expect(bareNames(sql).sort()).toEqual(["member_roles", "members"]);
  });

  it("onCommitteeSql compares the appointment to members by name", () => {
    const { sql } = qb.select({ onCommittee: onCommitteeSql() }).from(members).toSQL();
    expect(sql).toContain(`where "committee_appointments"."member_id" = "members"."id"`);
    expect(bareNames(sql).sort()).toEqual(["committee_appointments", "committee_positions", "members"]);
  });
});
