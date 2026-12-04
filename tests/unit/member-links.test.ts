import { getTableName, is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import * as schema from "../../src/db/schema/index.js";
import { MEMBER_LINKS } from "../../src/services/member-links.js";
import { ID_LISTS } from "../../src/services/member-merge.js";

// Is every column that points at a person decided, once, for the record
// export, the merge and the erase? The columns come from the Drizzle schema, so
// a new table fails here until src/services/member-links.ts names it. A unit
// test, so `verify --fast` runs it.

/** `table.column` → the table it references and its delete rule. */
const links = new Map<string, { target: string; onDelete: string }>();
for (const exported of Object.values(schema)) {
  if (!is(exported, PgTable)) continue;
  const cfg = getTableConfig(exported);
  for (const fk of cfg.foreignKeys) {
    const ref = fk.reference();
    const target = getTableName(ref.foreignTable);
    if (target !== "members" && target !== "memberships") continue;
    for (const col of ref.columns) links.set(`${cfg.name}.${col.name}`, { target, onDelete: fk.onDelete ?? "no action" });
  }
}
// Foreign keys the database has and the Drizzle schema does not declare:
// `members.archived_by` references members in migration 0115, but its Drizzle
// column is a bare `uuid("archived_by")`.
const DATABASE_ONLY = ["members.archived_by"];
const declaredInDrizzle = DATABASE_ONLY.filter((r) => links.has(r));
for (const r of DATABASE_ONLY) links.set(r, { target: "members", onDelete: "set null" });

describe("member links", () => {
  it("sees the schema, rather than passing vacuously", () => {
    expect(links.get("event_tickets.member_id")?.target).toBe("members");
    expect(links.get("membership_tier_changes.membership_id")?.target).toBe("memberships");
    expect(links.size).toBeGreaterThan(60);
    expect(declaredInDrizzle, "Declared in the Drizzle schema now: drop it from DATABASE_ONLY").toEqual([]);
  });

  it("decides every column that points at a person", () => {
    const missing = [...links.keys()].filter((r) => !MEMBER_LINKS[r]).sort();
    expect(
      missing,
      "These columns reference members or memberships but src/services/member-links.ts does not say what the record export, " +
        "the merge and the erase do with them. Left out, an erasure destroys them with no copy and a merge leaves them on a deleted record.",
    ).toEqual([]);
  });

  it("names only real references", () => {
    const unknown = Object.keys(MEMBER_LINKS).filter((r) => !links.has(r)).sort();
    expect(unknown, "Not a foreign key to members or memberships in the schema: remove the line").toEqual([]);
  });

  it("drops only a person's own rows, and follows a parent only through a membership", () => {
    const wrong = Object.entries(MEMBER_LINKS)
      .filter(([ref, l]) => {
        const target = links.get(ref)?.target;
        if (l.merge === "drop") return !ref.endsWith(".member_id") || target !== "members";
        if (l.merge === "parent") return target !== "memberships";
        return target === "memberships";
      })
      .map(([ref]) => ref);
    expect(wrong, "`drop` deletes by member_id; a membership's rows follow it (`parent`)").toEqual([]);
  });

  it("promises the erase dialog only rows the erase really keeps", () => {
    const cascades = Object.entries(MEMBER_LINKS)
      .filter(([ref, l]) => "kept" in l && l.kept && links.get(ref)?.onDelete !== "set null")
      .map(([ref]) => ref);
    expect(cascades, "The erase dialog says these are kept, but the foreign key deletes them with the person").toEqual([]);
  });

  it("rewrites every list of member ids, which has no foreign key to find", () => {
    const idLists: string[] = [];
    for (const exported of Object.values(schema)) {
      if (!is(exported, PgTable)) continue;
      const cfg = getTableConfig(exported);
      for (const col of cfg.columns) if (/(^|_)member_ids$/.test(col.name)) idLists.push(`${cfg.name}.${col.name}`);
    }
    expect(idLists).toContain("email_campaigns.audience_member_ids");
    expect(idLists.sort(), "A list of member ids the merge does not rewrite (ID_LISTS in src/services/member-merge.ts)").toEqual([...ID_LISTS].sort());
  });
});
