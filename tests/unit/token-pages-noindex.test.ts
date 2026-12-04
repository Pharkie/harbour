import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * A page reached by an emailed link (`[token]` in its path) prints what the
 * link was for: a member's name, a supervisor's, the hours claimed, an email
 * address. None of it belongs in a search index, so every one of them asks
 * not to be indexed, the way `SiteLayout` spells it (`noindex`).
 */
const PAGES = join(process.cwd(), "src", "pages");

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });

const tokenPages = walk(PAGES)
  .filter((f) => f.endsWith(".astro") && f.includes("[token]"))
  .map((f) => relative(process.cwd(), f).split("\\").join("/"))
  .sort();

describe("pages behind an emailed link", () => {
  it("are found (guards the guard)", () => {
    expect(tokenPages).toContain("src/pages/confirm-supervision/[token].astro");
    expect(tokenPages).toContain("src/pages/subscribe/[token].astro");
    expect(tokenPages.length).toBeGreaterThanOrEqual(6);
  });

  it.each(tokenPages)("%s asks not to be indexed", (page) => {
    const src = readFileSync(join(process.cwd(), page), "utf8");
    // The layout's opening tag, wherever its attributes wrap.
    const layout = /<(SiteLayout|[A-Z]\w*Layout)\b[^>]*>/.exec(src);
    expect(layout, `${page} renders no layout`).not.toBeNull();
    expect(layout![0]).toMatch(/\snoindex(\s|=|>|\/)/);
  });
});
