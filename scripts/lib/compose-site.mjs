// The site overlay's compose step, run in this repo (docs/open-source-split.md,
// phase 3). It copies `site/sea/public/` into `public/site/`, the extension
// point the public app serves at the site root (src/integrations/site-public.mjs),
// so the Society's logo, photos, documents and brand fonts keep their URLs
// while living outside the code that will go public.
//
// Of the overlay, only that folder is written. `public/site/` is gitignored and
// mirrored: a file deleted from the overlay is deleted here too. The step also
// writes any missing src/site/ file from its example
// (scripts/lib/site-extension-points.mjs).
//
// Incremental and idempotent: a file whose bytes already match is left
// alone, so the dev server, vitest and the seed can each call it at start-up
// without racing one another into a half-empty directory.
//
// Plain .mjs so astro.config.mjs can import it as well as Bun.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureExtensionPoints } from "./site-extension-points.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** @param {string} dir @returns {string[]} paths relative to dir */
function walk(dir) {
  /** @type {string[]} */
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full).map((p) => join(entry.name, p)));
    else if (entry.isFile() && entry.name !== ".DS_Store") out.push(entry.name);
  }
  return out;
}

/**
 * Mirror the overlay's public files into `public/site/`.
 * @param {string} [root] the repo root
 * @returns {{ copied: number, removed: number, total: number }}
 */
export function composeSite(root = repoRoot) {
  ensureExtensionPoints(root);
  const from = join(root, "site", "sea", "public");
  const to = join(root, "public", "site");
  const files = walk(from);
  // Always there, so an install with no overlay still has the folder the
  // Dockerfile copies.
  mkdirSync(to, { recursive: true });
  let copied = 0;
  let removed = 0;
  for (const rel of files) {
    const src = join(from, rel);
    const dest = join(to, rel);
    if (existsSync(dest) && statSync(dest).size === statSync(src).size && readFileSync(dest).equals(readFileSync(src))) continue;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    copied++;
  }
  const wanted = new Set(files);
  for (const rel of walk(to)) {
    if (wanted.has(rel)) continue;
    rmSync(join(to, rel));
    removed++;
  }
  return { copied, removed, total: files.length };
}

// `bun scripts/lib/compose-site.mjs`
if (globalThis.process?.argv[1] && relative(globalThis.process.argv[1], fileURLToPath(import.meta.url)) === "") {
  const r = composeSite();
  globalThis.console.log(`compose: ${r.total} overlay files in public/site (${r.copied} copied, ${r.removed} removed)`);
}
