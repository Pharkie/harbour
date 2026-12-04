import { describe, expect, it } from "vitest";

import { DOUBLED, FOUND, TABLE } from "./staff-actions-table.js";

/**
 * A NEW STAFF ACTION CANNOT ARRIVE WITHOUT SOMEBODY DECIDING WHO MAY DO IT.
 *
 * Every exported function in src/services that takes an actor must have its
 * line in ACTIONS (staff-actions-table.ts), and every line must name such a
 * function. Static, so it runs in `--fast`; tests/integration/
 * staff-actions.integration.test.ts then runs each action as every role.
 */
describe("every staff action is classified", () => {
  it("names every exported service function that takes an actor, and nothing else", () => {
    expect(FOUND.size).toBeGreaterThan(400);
    expect([...FOUND.keys()].filter((n) => !TABLE.has(n))).toEqual([]);
    expect([...TABLE.keys()].filter((n) => !FOUND.has(n))).toEqual([]);
  });

  it("places each service file in one area's table", () => {
    expect(DOUBLED).toEqual([]);
  });
});
