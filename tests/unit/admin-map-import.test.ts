import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// 🛑 THE MAP STACK NEVER ENTERS THE ADMIN'S ENTRY CHUNK.
//
// The admin is ONE client-only SPA behind a single entry (`<AdminApp
// client:only="react">` in pages/admin/[...path].astro), so a static import
// anywhere inside `src/admin` is paid for by every admin screen. maplibre-gl and
// leaflet together are the better part of a megabyte, and exactly two screens
// draw a map: the People list's Map view and the event record's venue tile.
//
// Both reach it lazily — `lazy(() => import("../components/DirectoryExplore"))`
// in PeopleList, and dynamic imports inside the effect in record/MapTile — and
// THAT IS THE THING THIS TEST HOLDS. Changing either to a static import is a
// one-line "simplification" that breaks nothing, shows up in no test, produces no
// console warning, and silently moves the whole renderer into the chunk served to
// somebody opening a member record.
//
// This is the SOURCE-level half of that check, which is the half that can run in
// a unit suite. Nothing here inspects the built output; what it asserts is the
// import STYLE that keeps the chunk split possible.
//
// 🛑 THE RULE IS ABOUT `src/admin`, NOT ABOUT THE WHOLE BUILD. The public site
// mounts DirectoryExplore as an Astro island (find-a-therapist.astro imports it
// at the top level and hydrates it with a client: directive), and Astro gives
// every island its own hydration entry. A static import there is correct and is
// not what this guards.

const ADMIN = fileURLToPath(new URL("../../src/admin", import.meta.url));

/** A specifier that pulls the map renderer in, directly or by holding it. */
const HEAVY = [
  /(^|\/)maplibre-gl(\/|$)/,
  /^@maplibre\//,
  /(^|\/)leaflet(\.markercluster)?(\/|$)/,
  // The two modules in this repo that hold the stack statically, on purpose.
  /(^|\/)DirectoryExplore$/,
  /(^|\/)maplibre-worker$/,
];

/**
 * A STATIC import line, and the specifier it names.
 *
 * `import type …` is allowed: types are erased, so a type-only reference to
 * DirectoryExplore's props costs nothing at runtime (PeopleList does exactly
 * that). `import(…)` is allowed and is the point of the whole test — the `\s+`
 * after `import` is what excludes it, since a dynamic import is followed
 * immediately by a bracket.
 */
const STATIC_IMPORT = /^\s*import\s+(?!type\b)(?:[^"'()]*\sfrom\s+)?["']([^"']+)["']/;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (name.endsWith(".ts") || name.endsWith(".tsx")) out.push(p);
  }
  return out;
}

describe("the admin bundle's map imports", () => {
  it("reaches maplibre and leaflet only through a dynamic import", () => {
    const offenders: string[] = [];
    for (const file of walk(ADMIN)) {
      const rel = relative(ADMIN, file).split(sep).join("/");
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          const spec = STATIC_IMPORT.exec(line)?.[1];
          if (spec && HEAVY.some((re) => re.test(spec))) offenders.push(`${rel}:${i + 1} → ${spec}`);
        });
    }
    // Named in the failure, because the fix is not obvious from the rule: the
    // import moves inside the effect (or behind `lazy`), it is not deleted.
    expect(offenders, `Static map import in the admin SPA — move it to a dynamic import(), or lazy() for a component:\n${offenders.join("\n")}`).toEqual([]);
  });
});
