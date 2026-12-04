// The installation's own files: its configuration, its journal's retired joint
// reviews, its old site's addresses, its brand shape and brand files, its menu
// seed, and the journal and publisher the pipeline names. Harbour ships each as
// `<name>.example.<ext>`; the real `<name>.<ext>` is the installation's,
// untracked in Harbour's own repo (its .gitignore lists them), so nothing an
// installation writes there is ever a change to Harbour.
//
// A file that is missing is written from its example, so a fresh clone builds,
// tests and serves as the example installation. One that exists is never
// touched. The compose step runs this (scripts/lib/compose-site.mjs), so the
// dev server, the build, vitest and the seed each have the files before they
// read them.
//
// Plain .mjs so astro.config.mjs can import it as well as Bun.
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const EXTENSION_POINTS = [
  "src/site/config.ts",
  "src/site/joint-reviews.ts",
  "src/site/legacy-redirects.ts",
  "src/site/brand-shape.ts",
  "src/site/brand.json",
  "src/site/nav-seed.ts",
  "src/site/wp-news-calls.ts",
  "scripts/pipeline/lib/journal_identity.py",
];

/** `src/site/brand.json` -> `src/site/brand.example.json`. @param {string} path */
export const exampleOf = (path) => path.replace(/(\.[a-z]+)$/, ".example$1");

/**
 * Write each missing extension point from its example.
 * @param {string} [root] the repo root
 * @returns {string[]} the paths written
 */
export function ensureExtensionPoints(root = repoRoot) {
  /** @type {string[]} */
  const written = [];
  for (const path of EXTENSION_POINTS) {
    const dest = join(root, path);
    const example = join(root, exampleOf(path));
    if (existsSync(dest) || !existsSync(example)) continue;
    copyFileSync(example, dest);
    written.push(path);
  }
  return written;
}

// `bun scripts/lib/site-extension-points.mjs`
if (globalThis.process?.argv[1] && relative(globalThis.process.argv[1], fileURLToPath(import.meta.url)) === "") {
  const written = ensureExtensionPoints();
  globalThis.console.log(written.length ? `site: wrote ${written.join(", ")} from the examples` : "site: every src/site/ file is in place");
}
