import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// The Settings save body is a hand-written WHITELIST, and a slice added to
// SettingsView and left out of it is dropped in silence: the page says
// "Settings saved.", the request succeeds, the response comes back unchanged,
// and the value is never stored. For the Gift Aid slice that is the HMRC
// reference, the gate for the whole feature; for the events slice, the
// per-booking ticket ceiling.
//
// A comment asking the next person to remember is not a guard. This is.
//
// Both sides are read from the real files, not from a list kept here: the type in
// data.ts, and the object literal in useSettings.ts. A slice added to one and not
// the other fails, which is the only failure mode worth catching.

const ADMIN = join(process.cwd(), "src", "admin");
const view = readFileSync(join(ADMIN, "data.ts"), "utf8");
const useSettings = readFileSync(join(ADMIN, "useSettings.ts"), "utf8");

/** The top-level keys of `export type SettingsView = { … }` in data.ts. */
function settingsViewKeys(): string[] {
  // Declared as an `interface` or a `type`: match either rather than pinning
  // the keyword, which is not what this test is about.
  const start = view.search(/export (?:interface|type) SettingsView\b/);
  expect(start, "SettingsView should be declared in src/admin/data.ts").toBeGreaterThan(-1);
  const open = view.indexOf("{", start);
  let depth = 0;
  let end = open;
  for (let i = open; i < view.length; i++) {
    if (view[i] === "{") depth++;
    else if (view[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = view.slice(open + 1, end);
  // Only keys at depth 0 of the type body — nested object shapes have their own.
  const keys: string[] = [];
  let d = 0;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (d === 0) {
      const m = /^(\w+)\??\s*:/.exec(trimmed);
      if (m?.[1]) keys.push(m[1]);
    }
    d += (line.match(/[{[]/g) ?? []).length - (line.match(/[}\]]/g) ?? []).length;
  }
  return keys;
}

/** The keys of the object passed to JSON.stringify in useSettings' save(). */
function patchBodyKeys(): string[] {
  const start = useSettings.indexOf("body: JSON.stringify({");
  expect(start, "save() should build its body with JSON.stringify").toBeGreaterThan(-1);
  const open = useSettings.indexOf("{", start);
  let depth = 0;
  let end = open;
  for (let i = open; i < useSettings.length; i++) {
    if (useSettings[i] === "{") depth++;
    else if (useSettings[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const body = useSettings.slice(open + 1, end);
  return [...body.matchAll(/^\s{10}(\w+):/gm)].map((m) => m[1]!);
}

describe("the Settings PATCH body carries every slice of SettingsView", () => {
  const viewKeys = settingsViewKeys();
  const bodyKeys = patchBodyKeys();

  // Guards the guard: if either parser silently matched nothing, the comparison
  // below would pass by being empty — which is precisely how a whitelist bug
  // survives. These numbers are floors, not exact counts, so adding a slice
  // doesn't require editing this test.
  it("reads both lists out of the real files", () => {
    expect(viewKeys.length, `parsed SettingsView keys: ${viewKeys.join(", ")}`).toBeGreaterThan(5);
    expect(bodyKeys.length, `parsed PATCH body keys: ${bodyKeys.join(", ")}`).toBeGreaterThan(5);
    // Known slices: a parser that cannot see these proves nothing about them.
    for (const known of ["giftAid", "membership", "events"]) {
      expect(viewKeys, `${known} should be a SettingsView slice`).toContain(known);
    }
  });

  it("sends every editable slice", () => {
    const missing = viewKeys.filter((k) => !bodyKeys.includes(k));
    expect(
      missing,
      `These slices of SettingsView are never sent by useSettings' save(), so editing them ` +
        `succeeds silently and stores nothing. Add them to the body: ${missing.join(", ")}`,
    ).toEqual([]);
  });
});
