import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { Window } from "happy-dom";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Every file upload box takes a dropped file (docs/conventions.md, "File upload
// boxes take a dropped file"). So every `<input type="file">` in src/ sits
// inside a `data-file-drop` box that is wired: in a React component the box
// carries `ref={fileDropRef}`, and an Astro file that draws one calls
// `enableFileDrops()` from its script. A new upload box that skips it fails
// here.

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Files whose file inputs genuinely cannot take a drop, each with the reason.
 * Empty: every upload box in src/ takes one. An entry needs a reason a reviewer
 * would accept (no box on screen to drop onto, say), not "not done yet".
 */
const ALLOWED: Record<string, string> = {};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx|astro)$/.test(name)) out.push(p);
  }
  return out;
}

type Site = { at: string; wired: boolean };

const attr = (el: ts.JsxOpeningLikeElement, name: string) =>
  el.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name);

const isFileType = (a: ts.JsxAttribute | undefined) => {
  const init = a?.initializer;
  if (!init) return false;
  if (ts.isStringLiteral(init)) return init.text === "file";
  return ts.isJsxExpression(init) && !!init.expression && ts.isStringLiteralLike(init.expression) && init.expression.text === "file";
};

/** A React file's inputs: each must have an ancestor box with `data-file-drop` and `ref={fileDropRef}`. */
function tsxSites(rel: string, src: string): Site[] {
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const sites: Site[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && node.tagName.getText() === "input" && isFileType(attr(node, "type"))) {
      let wired = false;
      for (let p: ts.Node | undefined = ts.isJsxOpeningElement(node) ? node.parent.parent : node.parent; p; p = p.parent) {
        if (!ts.isJsxElement(p)) continue;
        const ref = attr(p.openingElement, "ref")?.initializer;
        if (attr(p.openingElement, "data-file-drop") && ref && ts.isJsxExpression(ref) && ref.expression?.getText() === "fileDropRef") {
          wired = true;
          break;
        }
      }
      sites.push({ at: `${rel}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, wired });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return sites;
}

/** An Astro file's inputs: each inside a `data-file-drop` element, and the file calls `enableFileDrops()`. */
function astroSites(rel: string, src: string): Site[] {
  const template = src
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, "");
  const doc = new Window().document;
  doc.body.innerHTML = template;
  const calls = /\benableFileDrops\(/.test(src);
  return Array.from(doc.querySelectorAll('input[type="file"]')).map((input, i) => ({
    at: `${rel} (file input ${i + 1}${input.getAttribute("name") ? `, name="${input.getAttribute("name")}"` : ""})`,
    wired: calls && !!input.closest("[data-file-drop]"),
  }));
}

function sites(): Site[] {
  const found: Site[] = [];
  for (const file of walk(join(ROOT, "src"))) {
    const rel = relative(ROOT, file).split(sep).join("/");
    if (rel in ALLOWED) continue;
    const src = readFileSync(file, "utf8");
    if (!src.includes("file")) continue;
    found.push(...(rel.endsWith(".tsx") ? tsxSites(rel, src) : astroSites(rel, src)));
  }
  return found;
}

describe("file drop guard", () => {
  it("tells a wired box from an unwired one, in each shape it is written", () => {
    expect(tsxSites("a.tsx", `const A = () => <div><input type="file" /></div>;`)).toEqual([{ at: "a.tsx:1", wired: false }]);
    expect(tsxSites("a.tsx", `const A = () => <div data-file-drop><input type={"file"} /></div>;`)[0]!.wired).toBe(false);
    expect(tsxSites("a.tsx", `const A = () => <div data-file-drop ref={fileDropRef}><label><input type="file" /></label></div>;`)[0]!.wired).toBe(true);
    expect(tsxSites("a.tsx", `const A = () => <div><input type="text" /></div>;`)).toEqual([]);
    expect(astroSites("a.astro", `---\nconst x = 1;\n---\n<div><input type="file" /></div><script>enableFileDrops();</script>`)[0]!.wired).toBe(false);
    expect(astroSites("a.astro", `<div data-file-drop><input type="file" name="photo" /></div>`)[0]!.wired).toBe(false);
    expect(astroSites("a.astro", `<form data-file-drop><input type="file" name="photo" /></form><script>enableFileDrops();</script>`)[0]!.wired).toBe(true);
  });

  it("finds the upload boxes (a sweep that finds none proves nothing)", () => {
    expect(sites().length).toBeGreaterThanOrEqual(20);
  });

  it("every file input in src/ is in a wired drop box", () => {
    expect(sites().filter((s) => !s.wired).map((s) => s.at)).toEqual([]);
  });

  it("every allow-listed file still has a file input, and says why", () => {
    for (const [rel, why] of Object.entries(ALLOWED)) {
      expect(why.length, rel).toBeGreaterThan(20);
      expect(readFileSync(join(ROOT, rel), "utf8"), rel).toMatch(/type=["{]*"?file/);
    }
  });
});
