import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { toCsv } from "../../src/lib/csv.js";

// EVERY CSV HARBOUR WRITES GOES THROUGH lib/csv.ts, the one cell writer that
// makes a cell starting `=`, `+`, `-`, `@`, a tab or a CR inert. Names, titles
// and billing names are typed by the public, and a staff member opens these
// files in a spreadsheet. A writer that quotes its own cells (`""` for `"`)
// quotes without neutralising, so the doubling of a quote is the signature this
// sweep looks for. It walks `scripts/` too: a migration's CSV of payers is
// opened in the same spreadsheet.

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SWEPT = ["src", "scripts"] as const;

/** Files that double a quote and are not hand-rolling a CSV cell writer. */
const ALLOWED: Record<string, string> = {
  "src/lib/csv.ts": "the cell writer itself",
  // Neutralises the columns a person reads (`inert`) and leaves the key columns
  // raw, because readLinkRows reads them back.
  "scripts/migrate/wp-payer-links.ts": "a file the importer reads back",
  "scripts/lib/worktree-clean.ts": "a Postgres identifier, not a CSV",
};

const QUOTE_DOUBLING = /replace(?:All)?\(\s*(?:\/"\/g|'"'|"\\"")\s*,\s*(?:'""'|"\\"\\"")\s*\)/;

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|astro|mjs)$/.test(name)) out.push(full);
  }
  return out;
}

describe("the CSV chokepoint", () => {
  it("finds no CSV cell quoted outside lib/csv.ts", () => {
    const offenders = SWEPT.flatMap((d) => walk(join(ROOT, d), []))
      .map((f) => relative(ROOT, f).split(sep).join("/"))
      .filter((f) => !(f in ALLOWED))
      .filter((f) => QUOTE_DOUBLING.test(readFileSync(join(ROOT, f), "utf8")));
    expect(offenders, "a hand-rolled CSV writer: build the file with toCsv from src/lib/csv.ts").toEqual([]);
  });

  it("sees the signature it is looking for", () => {
    // The sweep is only as good as its pattern: these are the shapes the two
    // script writers had before they moved onto toCsv.
    expect(QUOTE_DOUBLING.test(`const q = (s: unknown) => \`"\${String(s ?? "").replace(/"/g, '""')}"\`;`)).toBe(true);
    expect(QUOTE_DOUBLING.test(`v.replaceAll('"', '""')`)).toBe(true);
  });

  it("writes a payer's hostile billing name as inert text", () => {
    // What the unmatched-payers file now carries for a name typed as a formula.
    expect(toCsv(["order", "name"], [["1042", '=HYPERLINK("https://example.org","Pay here")']])).toBe(`order,name\n1042,"'=HYPERLINK(""https://example.org"",""Pay here"")"`);
  });
});
