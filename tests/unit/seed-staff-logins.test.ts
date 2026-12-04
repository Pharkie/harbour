import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { STAFF_ROLES } from "../../src/lib/capabilities.js";

// One login per staff role, enforced rather than asserted in prose.
//
// The audit brief tells an auditor the seed gives "one login per staff role",
// and every authorization test in the checklist depends on it. The roles with
// `people: "none"` (website_editor, journal_admin) are the tightest boundaries
// in the matrix and the ones an authorization test most needs to try.
//
// 🛑 The assertion reads the real seed FILE, not a copy of the list. Both sides
// of it deriving from the same head would prove only that this test agrees with
// itself. Importing src/db/seed.ts is not an option: it connects and seeds on
// import.
const SEED = resolve(import.meta.dirname, "../../src/db/seed.ts");

function seededStaffRoles(): string[] {
  const src = readFileSync(SEED, "utf8");
  const block = /const STAFF_LOGINS:[\s\S]*?\n {2}\];/.exec(src);
  expect(block, "STAFF_LOGINS is no longer a literal array in src/db/seed.ts").not.toBeNull();
  return [...block![0].matchAll(/role:\s*"([a-z_]+)"/g)].map((m) => m[1]!);
}

describe("the dev seed's staff logins", () => {
  it("covers every staff role", () => {
    const seeded = seededStaffRoles();
    expect([...STAFF_ROLES].sort()).toEqual([...seeded].sort());
  });

  it("gives each role exactly one login, so a role test cannot pick the wrong account", () => {
    const seeded = seededStaffRoles();
    expect(new Set(seeded).size).toBe(seeded.length);
  });
});
