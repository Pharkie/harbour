import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// 🛑 A REACT STATE SETTER IS NEVER CALLED WITH A SPREAD OF THE STATE IT REPLACES.
//
// `setDraft({ ...draft, ...patch })` spreads the object THIS RENDER closed over.
// A second write that reaches the same state before a re-render — another write
// in the same React batch, or one from a callback authored in an earlier render,
// such as the postcode lookup's late reply — spreads that same stale object, and
// whichever landed first is discarded. Nothing throws and nothing logs; the
// field simply reverts. `tests/unit/stale-draft-writes.test.tsx` demonstrates
// the loss on real components; this file keeps the shape out.
//
// The rule is mechanical, which is why it can be a test: pass an updater,
// `setDraft((d) => ({ ...d, ...patch }))`, or pass a fresh object that spreads
// nothing. The shape is easy to write and turns up across the admin, so a
// reviewer noticing it case by case is not the guard.

const ROOT = join(import.meta.dirname, "..", "..", "src");

/**
 * A setter call whose first argument is an object literal opening with a
 * spread. Deliberately shallow: it matches the shape, not the identifier being
 * spread, because `{ ...somethingElse, … }` in a setter is the same hazard
 * wearing a different name.
 */
const BANNED = /\bset[A-Z][A-Za-z0-9_$]*\(\{\s*\.\.\./;

/**
 * Not React state setters, so the rule does not apply and the functional form
 * is not available to them. Each entry has to earn its place here.
 */
const ALLOWED = new Map<string, string>([
  [
    "setFiltersAndUrl",
    // A useCallback wrapper round setFilters that ALSO writes the URL. React
    // may invoke an updater twice (StrictMode does), so the history write
    // cannot move inside one — and these are archive-checker filters, where a
    // dropped click costs a re-click rather than typed data.
    "src/components/ArchiveChecker.tsx",
  ],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry) ? [path] : [];
  });
}

describe("state setters read the state they replace", () => {
  it("🛑 no setter anywhere in src/ is called with a spread of captured state", () => {
    const offences: string[] = [];

    for (const path of sourceFiles(ROOT)) {
      const relative = path.slice(path.indexOf("src/"));
      readFileSync(path, "utf8")
        .split("\n")
        .forEach((line, i) => {
          const hit = BANNED.exec(line);
          if (!hit) return;
          const setter = hit[0].slice(0, hit[0].indexOf("("));
          if (ALLOWED.get(setter) === relative) return;
          offences.push(`${relative}:${i + 1}  ${line.trim()}`);
        });
    }

    expect(
      offences,
      "Spreading captured state into a setter loses a concurrent write. Use setX((d) => ({ ...d, ...patch })).",
    ).toEqual([]);
  });

  it("the allowlist names only files that exist and still contain the exception", () => {
    // An exemption outliving the code it excuses is how a guard quietly stops
    // guarding — so the allowlist has to keep being true.
    for (const [setter, relative] of ALLOWED) {
      const source = readFileSync(join(ROOT, "..", relative), "utf8");
      expect(source, `${relative} no longer calls ${setter} — drop it from the allowlist`).toContain(`${setter}(`);
    }
  });

  it("catches the shape it is meant to catch", () => {
    // The regex is the whole guard, so it is worth one line proving it is not
    // vacuous — a green over a pattern that never matches anything is the
    // failure mode a source scan has and a behavioural test does not.
    expect(BANNED.test("const set = (patch) => setDraft({ ...draft, ...patch });")).toBe(true);
    expect(BANNED.test("setMeta({ ...meta, title: v })")).toBe(true);
    expect(BANNED.test("setDraft((d) => ({ ...d, ...patch }))")).toBe(false);
    expect(BANNED.test("setDraft(emptyDraft)")).toBe(false);
    expect(BANNED.test("setVenues((vs) => [...vs, created])")).toBe(false);
  });
});
