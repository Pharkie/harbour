import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// The HMRC Gift Aid reference is the gate for the whole Gift Aid feature:
// blank means no donation form anywhere collects a declaration. A
// hand-maintained whitelist in useSettings.save() that misses a slice drops it
// in silence: the request succeeds, the page re-renders from the response,
// which comes back unchanged, and the field reverts as though it had never
// been typed, under a cheerful "Settings saved.".
//
// So every editable slice of SettingsView must appear in the PATCH body.

const SRC = new URL("../../src", import.meta.url).pathname;
const view = readFileSync(`${SRC}/admin/data.ts`, "utf8");
const hook = readFileSync(`${SRC}/admin/useSettings.ts`, "utf8");

/** The top-level keys of `interface SettingsView` in the admin bundle. */
function settingsViewKeys(): string[] {
  const start = view.indexOf("export interface SettingsView");
  const body = view.slice(start, view.indexOf("\n}", start));
  const keys: string[] = [];
  // Only lines at one indent level — nested object members are indented further.
  for (const line of body.split("\n").slice(1)) {
    const m = /^ {2}([A-Za-z][A-Za-z0-9]*)\??:/.exec(line);
    if (m) keys.push(m[1]!);
  }
  return keys;
}

/** The keys actually sent in the PATCH body of `save()`. */
function patchedKeys(): string[] {
  const i = hook.indexOf("JSON.stringify({");
  const body = hook.slice(i, hook.indexOf("}),", i));
  return [...body.matchAll(/^\s{10}([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1]!);
}

describe("the settings form saves every field it shows", () => {
  it("PATCHes every slice of SettingsView", () => {
    const declared = settingsViewKeys();
    const sent = patchedKeys();

    // Sanity: if the parse breaks, this test must fail loudly rather than pass
    // by comparing two empty lists — the exact way a guard becomes decoration.
    expect(declared.length, "parsed no keys from SettingsView — fix the parser").toBeGreaterThan(4);
    expect(sent.length, "parsed no keys from the PATCH body — fix the parser").toBeGreaterThan(3);

    const missing = declared.filter((k) => !sent.includes(k));
    expect(
      missing,
      `useSettings.save() drops ${missing.join(", ")}. A field the form shows but never sends ` +
        `saves without error and silently reverts. Add it to the PATCH body.`,
    ).toEqual([]);
  });
});
