import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ensureExtensionPoints, EXTENSION_POINTS, exampleOf } from "../../scripts/lib/site-extension-points.mjs";

const ROOT = join(import.meta.dirname, "../..");

describe("an installation's own src/site/ files", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function rootWithExamples(): string {
    dir = mkdtempSync(join(tmpdir(), "site-ext-"));
    for (const p of EXTENSION_POINTS) mkdirSync(dirname(join(dir, p)), { recursive: true });
    for (const p of EXTENSION_POINTS) writeFileSync(join(dir, exampleOf(p)), `// example ${p}\n`);
    return dir;
  }

  it("ships an example beside every one", () => {
    for (const p of EXTENSION_POINTS) expect(existsSync(join(ROOT, exampleOf(p))), exampleOf(p)).toBe(true);
  });

  it("writes a missing one from its example, so a fresh clone builds", () => {
    const root = rootWithExamples();
    expect(ensureExtensionPoints(root)).toEqual(EXTENSION_POINTS);
    for (const p of EXTENSION_POINTS) expect(readFileSync(join(root, p), "utf8")).toBe(`// example ${p}\n`);
  });

  it("never touches one the installation wrote", () => {
    const root = rootWithExamples();
    writeFileSync(join(root, "src/site/config.ts"), "// ours\n");
    expect(ensureExtensionPoints(root)).not.toContain("src/site/config.ts");
    expect(readFileSync(join(root, "src/site/config.ts"), "utf8")).toBe("// ours\n");
    expect(ensureExtensionPoints(root)).toEqual([]);
  });

  it("is ignored by the public tree's .gitignore, so writing one never dirties it", () => {
    // In this repo the public .gitignore is site/public-template's; in the public tree, its own.
    const template = join(ROOT, "site/public-template/.gitignore");
    const lines = readFileSync(existsSync(template) ? template : join(ROOT, ".gitignore"), "utf8").split("\n");
    for (const p of EXTENSION_POINTS) expect(lines, p).toContain(`/${p}`);
  });
});

describe("the pipeline's journal identity in the public tree", () => {
  it("imports lib.journal_identity from the example when the real file is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "pipeline-id-"));
    try {
      mkdirSync(join(dir, "lib"));
      for (const f of ["__init__.py", "journal_identity.example.py"]) writeFileSync(join(dir, "lib", f), readFileSync(join(ROOT, "scripts/pipeline/lib", f)));
      const r = spawnSync("python3", ["-I", "-c", "import sys; sys.path.insert(0, '.'); from lib.journal_identity import JOURNAL_TITLE; print(JOURNAL_TITLE)"], { cwd: dir, encoding: "utf8" });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout.trim().length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
