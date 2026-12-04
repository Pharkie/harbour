#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Stops Vite's pre-bundle cache going stale, which has broken the admin island
 * three times now and is invisible when it does: the page renders blank, the
 * server log looks healthy, and the only clue is a "program reload" line or a
 * 504 "Outdated Optimize Dep" in the browser console.
 *
 * THE MECHANISM. Vite pre-bundles dependencies and stamps every module URL with
 * a `browserHash`. Meeting a dependency it has not pre-bundled makes it
 * re-optimise and mint a NEW hash, so every URL an open tab is holding stops
 * resolving. Two things trigger that:
 *
 *   1. A dependency installed while the server was running, or between runs.
 *      → Fixed here: the cache is cleared when the dependency set changes, at
 *        STARTUP, when no tab exists to be invalidated.
 *   2. A dependency already installed but reached for the first time mid-session
 *      — a lazily imported one, which is the worst case, because it is reached
 *      when somebody opens the screen that needs it.
 *      → Fixed by declaring it in `optimizeDeps.include` (astro.config.mjs).
 *        This script reports anything Vite optimised that is not declared there,
 *        so that list stops depending on somebody remembering.
 *
 * Cheap: two file reads and a hash when nothing has changed.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Where node_modules actually is — a worktree has none of its own. */
function findNodeModules(): string | null {
  let dir = root;
  for (let up = 0; up < 6; up++) {
    const candidate = join(dir, "node_modules");
    if (existsSync(join(candidate, "astro"))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const nodeModules = findNodeModules();
if (!nodeModules) process.exit(0); // nothing installed yet; astro will say so

const viteCache = join(nodeModules, ".vite");
const stampFile = join(nodeModules, ".harbour-vite-deps");

/** What the dependency set is right now: the lockfile plus the declared deps. */
function fingerprint(): string {
  const hash = createHash("sha256");
  for (const file of ["bun.lock", "package.json"]) {
    const path = join(root, file);
    if (existsSync(path)) hash.update(readFileSync(path));
  }
  return hash.digest("hex");
}

/** Optimised-but-undeclared deps: the ones that will re-optimise mid-session. */
function undeclared(): string[] {
  const metadata = join(viteCache, "deps", "_metadata.json");
  const config = join(root, "astro.config.mjs");
  if (!existsSync(metadata) || !existsSync(config)) return [];
  try {
    const optimized = Object.keys(JSON.parse(readFileSync(metadata, "utf8")).optimized ?? {});
    const declared = readFileSync(config, "utf8");
    return optimized.filter(
      (dep) =>
        // Astro's own entries are injected by the integration, not by us.
        !dep.startsWith("astro") && !dep.includes(" > ") && !declared.includes(`"${dep}"`),
    );
  } catch {
    return [];
  }
}

const missing = undeclared();
if (missing.length) {
  console.log(`[vite-cache] optimised but NOT declared in astro.config.mjs optimizeDeps.include:`);
  for (const dep of missing) console.log(`[vite-cache]   ${dep}`);
  console.log(`[vite-cache] Add them, or the first page that imports one re-optimises and blanks every open tab.`);
}

// 🛑 Only OUR node_modules is ours to clear. A worktree with no install of its
// own resolves to the PRIMARY checkout's node_modules — whose .vite cache is
// serving the primary's (and other worktrees') RUNNING dev servers. Two
// checkouts on different lockfiles would alternately clear it under each
// other, recreating the exact blank-island failure this guard exists to stop.
if (nodeModules !== join(root, "node_modules")) {
  process.exit(0);
}

const now = fingerprint();
const before = existsSync(stampFile) ? readFileSync(stampFile, "utf8").trim() : "";

if (before !== now) {
  if (existsSync(viteCache)) {
    rmSync(viteCache, { recursive: true, force: true });
    console.log("[vite-cache] dependencies changed — cleared node_modules/.vite so nothing re-optimises mid-session");
  }
  writeFileSync(stampFile, now);
}
