import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// 🛑 THE PRODUCTION CSP REFUSES `<style is:inline>`. Astro's style-src is the
// per-build hashes of the styles it PROCESSES, plus 'self' and Google Fonts
// (security.csp in astro.config.mjs). `is:inline` opts a block out of
// processing, so it is never hashed, and the browser drops it with "Applying
// inline style violates the following Content Security Policy directive". Dev
// sends no CSP, so it looks right on every screen but the beta. A plain
// `<style>`, with `:global(...)` where it must reach outside the component, is
// hashed.
//
// The same holds for a `<style>` written INSIDE a template expression
// (`{cond && <style>...</style>}`, a `.map(...)`): Astro leaves it raw, never
// hashes it, and the CSP blocks it the same way (train 140's red).
/** Component source without its frontmatter. */
const templateOf = (source: string): string => source.replace(/^---[\s\S]*?\n---/, "");

/** True when a `<style` opens inside a `{ ... }` template expression. */
export function hasStyleInExpression(source: string): boolean {
  const t = templateOf(source);
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    const rest = t.slice(i);
    // Whole blocks Astro handles itself: their own braces are not expressions.
    const block = /^<(style|script)\b[^>]*(?<!\/)>[\s\S]*?<\/\1>/.exec(rest);
    if (block) {
      if (block[1] === "style" && depth > 0) return true;
      i += block[0].length - 1;
      continue;
    }
    if (rest.startsWith("{/*")) {
      const end = t.indexOf("*/}", i);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (rest.startsWith("<!--")) {
      const end = t.indexOf("-->", i);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (t[i] === "{") depth++;
    else if (t[i] === "}" && depth > 0) depth--;
  }
  return false;
}

describe("hasStyleInExpression", () => {
  it("flags a style in an expression and not a top-level one", () => {
    expect(hasStyleInExpression("<div>{ok && <style>.a{color:red}</style>}</div>")).toBe(true);
    expect(hasStyleInExpression("<div>{items.map((i) => <li>{i}</li>)}</div>\n<style>.a{color:red}</style>")).toBe(false);
    expect(hasStyleInExpression("---\nconst a = { b: 1 };\n---\n<style>.a{color:red}</style>")).toBe(false);
  });
});

describe("no Astro component carries an inline <style>", () => {
  const SRC = fileURLToPath(new URL("../../src", import.meta.url));
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : name.endsWith(".astro") ? [full] : [];
    });

  it("finds no `<style is:inline>` under src/", () => {
    const offenders = walk(SRC)
      .filter((file) => /<style\b[^>]*\bis:inline\b/.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });

  it("finds no `<style>` inside a template expression under src/", () => {
    const offenders = walk(SRC)
      .filter((file) => hasStyleInExpression(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });
});
