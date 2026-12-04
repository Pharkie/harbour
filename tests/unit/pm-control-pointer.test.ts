import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

// A touch target steps down with the pointer, never with the width
// (ds/principles.html, ds/space.html "Density"): 44px by default, its dense
// size only under `pointer-fine:` / `@media (pointer: fine)`. The second
// describe below holds every class list and the stylesheet to that.
//
// `.pm-control` is 44px unless the pointer is a mouse (src/styles/global.css,
// ds/principles.html). A link that hands the 44px box's extra height back
// with a negative margin (`-my-3`) has to undo that margin with a mouse
// (`pointer-fine:my-0`), or its drawn line is pulled over its neighbours. The
// e2e spec (tests/e2e/tap-targets.spec.ts) measures the pages it visits; this
// holds every class list in `src/` to it, pages no spec visits included.

const ROOT = process.cwd();
const SRC = join(ROOT, "src");

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.(astro|tsx|ts)$/.test(e.name) ? [join(dir, e.name)] : [],
  );

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** Every one-line string literal in `src/`, split into tokens, with where it is. */
function classLists(): { where: string; tokens: string[] }[] {
  const out: { where: string; tokens: string[] }[] = [];
  for (const f of files(SRC)) {
    const text = stripComments(readFileSync(f, "utf8"));
    // Double-quoted and template strings: a class list is one, and prose's
    // apostrophes are not.
    for (const m of text.matchAll(/(["`])((?:(?!\1)[^\n])*)\1/g)) {
      out.push({ where: `${relative(ROOT, f)}: ${m[2]!.slice(0, 80)}`, tokens: m[2]!.split(/\s+/).filter(Boolean) });
    }
  }
  return out;
}

/** Each string literal that carries `pm-control` as a class. */
const pmControlClassLists = () => classLists().filter(({ tokens }) => tokens.includes("pm-control"));

/** The sides a margin utility sets: `my-3` → t,b; `m-0` → all four. */
const SIDES: Record<string, string[]> = { m: ["t", "r", "b", "l"], my: ["t", "b"], mx: ["l", "r"], mt: ["t"], mb: ["b"], ml: ["l"], mr: ["r"] };
const sidesOf = (utility: string): string[] => SIDES[/^-?(m[xytblr]?)-/.exec(utility)?.[1] ?? ""] ?? [];

describe(".pm-control with a mouse", () => {
  it("finds the class lists it checks", () => {
    expect(pmControlClassLists().length).toBeGreaterThan(20);
  });

  it("undoes every hand-back margin with a mouse", () => {
    const missing: string[] = [];
    for (const { where, tokens } of pmControlClassLists()) {
      const bare = tokens.filter((t) => !t.includes(":"));
      const handedBack = bare.filter((t) => t.startsWith("-m")).flatMap(sidesOf);
      const undone = new Set(tokens.filter((t) => t.startsWith("pointer-fine:m")).flatMap((t) => sidesOf(t.slice("pointer-fine:".length))));
      const left = [...new Set(handedBack)].filter((s) => !undone.has(s));
      if (left.length > 0) missing.push(`${where} (margin-${left.join(", margin-")})`);
    }
    expect(missing, "a .pm-control's negative margin with no pointer-fine: margin beside it").toEqual([]);
  });

  it("is lifted only under `pointer: fine`", () => {
    const css = stripComments(readFileSync(join(SRC, "styles", "global.css"), "utf8")).replace(/\s+/g, " ");
    expect(css).toContain("@media (pointer: fine) { .pm-control { min-height: auto; min-width: auto; } }");
    const mediaBlocks = [...css.matchAll(/@media[^{]*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g)];
    const scoping = mediaBlocks.filter((b) => /\.pm-control\b/.test(b[1]!)).map((b) => b[0]!.slice(0, 40));
    expect(scoping, "a media query other than `pointer: fine` sizes .pm-control").toEqual(["@media (pointer: fine) { .pm-control { m"]);
  });
});

// A width variant beside a 44px size is how the dense parts used to step down
// at 1024px, which gave an iPad held sideways (a finger, 1180px) desktop sizes.
const BREAKPOINT = "(?:sm|md|lg|xl|2xl)";
const TALL = new Set(["min-h-11", "h-11", "size-11", "min-h-[44px]", "pm-control", "hm-control", "field"]);
const WIDE = new Set(["min-w-11", "w-11", "size-11"]);

describe("a dense part steps down with the pointer, never the width", () => {
  it("finds class lists that carry a 44px size", () => {
    expect(classLists().filter(({ tokens }) => tokens.some((t) => TALL.has(t))).length).toBeGreaterThan(50);
  });

  it("never gives a part 44px only below a width (`max-lg:min-h-11`)", () => {
    const below = new RegExp(`^max-${BREAKPOINT}:(?:min-h|min-w|h|w|size)-(?:11|\\[44px\\])$`);
    const found = classLists().flatMap(({ where, tokens }) => tokens.filter((t) => below.test(t)).map((t) => `${where} (${t})`));
    expect(found, "a 44px size scoped below a width: use the size, and its dense one under pointer-fine:").toEqual([]);
  });

  it("never takes a 44px size away above a width (`lg:min-h-0`, `lg:h-8`)", () => {
    const tallAbove = new RegExp(`^${BREAKPOINT}:(?:min-h|h)-`);
    const wideAbove = new RegExp(`^${BREAKPOINT}:(?:min-w|w)-`);
    const found: string[] = [];
    for (const { where, tokens } of classLists()) {
      if (tokens.some((t) => TALL.has(t))) found.push(...tokens.filter((t) => tallAbove.test(t)).map((t) => `${where} (${t})`));
      if (tokens.some((t) => WIDE.has(t))) found.push(...tokens.filter((t) => wideAbove.test(t)).map((t) => `${where} (${t})`));
    }
    expect(found, "a 44px size shrunk by a width variant: shrink it under pointer-fine: instead").toEqual([]);
  });

  it("sizes the Small button, a chip's × and both link classes only under `pointer: fine`", () => {
    const css = stripComments(readFileSync(join(SRC, "styles", "global.css"), "utf8")).replace(/\s+/g, " ");
    const mediaBlocks = [...css.matchAll(/@media[^{]*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g)];
    for (const cls of [".btn-sm", ".chip-x", ".pm-control", ".hm-control"]) {
      const re = new RegExp(`${cls.replace(".", "\\.")}(?![\\w-])`);
      const queries = mediaBlocks.filter((b) => re.test(b[1]!)).map((b) => b[0]!.slice(0, b[0]!.indexOf("{")).trim());
      expect(queries.filter((q) => q !== "@media (pointer: fine)"), `a media query other than \`pointer: fine\` sizes ${cls}`).toEqual([]);
    }
    expect(css).toContain("@media (pointer: fine) { .btn-sm { min-height: var(--control-h-sm);");
    expect(css).toContain(".chip-x::after { content: none; }");
  });
});
