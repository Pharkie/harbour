import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// Every `content-disposition` header set in src/ is built by
// src/lib/content-disposition.ts. A filename written into the header raw is a
// 500 the first time someone uploads "Łódź certificate.pdf": a header value
// must be Latin-1, and `new Response` throws on anything beyond it. So a route
// that writes the header itself fails here, even with a name it makes up,
// because the next route is copied from it.

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const OWNER = "src/lib/content-disposition.ts";

/** A header being SET: an object key, or the name passed to set/append. A read
 *  (`headers.get("content-disposition")`) has neither `:` nor `,` after it. */
const SETTER = /["'`]content-disposition["'`]\s*[:,]\s*/gi;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|mjs|astro)$/.test(name)) out.push(p);
  }
  return out;
}

/** Each place src/ sets the header, and whether its value comes from the helper. */
function sites(): { at: string; ok: boolean }[] {
  const found: { at: string; ok: boolean }[] = [];
  for (const file of walk(join(ROOT, "src"))) {
    const rel = relative(ROOT, file).split(sep).join("/");
    if (rel === OWNER) continue;
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(SETTER)) {
      const line = src.slice(0, m.index).split("\n").length;
      found.push({ at: `${rel}:${line}`, ok: src.startsWith("contentDisposition(", m.index! + m[0].length) });
    }
  }
  return found;
}

describe("content-disposition chokepoint", () => {
  it("the pattern sees a raw header in each shape it can be written", () => {
    for (const raw of [
      `"content-disposition": \`inline; filename="\${name}"\``,
      `"Content-Disposition": 'attachment; filename="x.csv"'`,
      `headers.set("content-disposition", \`attachment; filename="\${n}"\`)`,
      `["Content-Disposition", "inline"]`,
    ]) {
      expect([...raw.matchAll(SETTER)], raw).toHaveLength(1);
    }
    expect([...`r.headers.get("content-disposition")`.matchAll(SETTER)]).toHaveLength(0);
  });

  it("finds the routes that serve files (a sweep that finds none proves nothing)", () => {
    expect(sites().length).toBeGreaterThanOrEqual(25);
  });

  it("every header set in src/ comes from contentDisposition()", () => {
    expect(sites().filter((s) => !s.ok).map((s) => s.at)).toEqual([]);
  });
});
