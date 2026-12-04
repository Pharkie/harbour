#!/usr/bin/env bun
/**
 * `bun run test:pipeline`: the journal pipeline's pytest suite
 * (scripts/pipeline/tests), in the pipeline's own venv. A step of
 * `bun run verify`, `--fast` and `--ci=checks` included.
 *
 * 🛑 THE VENV IS MADE HERE, ON DEMAND, because a fresh worktree and a CI runner
 * have none (`scripts/pipeline/.venv/` is gitignored). Missing, it is created
 * from `python3.15` (what Dockerfile.pipeline runs), or `python3` where that is
 * not on the PATH. Either way the requirements are installed whenever
 * requirements.txt differs from what was last installed, which the stamp file
 * inside the venv records. A warm venv costs nothing; a cold one is a pip
 * install of four pinned packages, seconds.
 *
 * A venv that exists is reused as it is, so packages installed by hand (gspread,
 * for `pipe4 --sheet`) survive. Only one whose interpreter no longer runs is
 * rebuilt.
 *
 * No network and no corpus in the suite itself: the tests that read the private
 * journal corpus skip unless `scripts/pipeline/private` is linked, and a gate's
 * checkout never has it.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ensureExtensionPoints } from "../lib/site-extension-points.mjs";

const ROOT = join(import.meta.dirname, "../..");
const PIPELINE = join(ROOT, "scripts/pipeline");
const VENV = join(PIPELINE, ".venv");
const PY = join(VENV, "bin/python");
const REQUIREMENTS = join(PIPELINE, "requirements.txt");
const STAMP = join(VENV, ".harbour-requirements.sha256");

const runs = (cmd: string, args: string[]): boolean => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;

function run(cmd: string, args: string[]): void {
  const result = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  if (result.status !== 0) {
    console.error(`\npipeline tests: \`${cmd} ${args.join(" ")}\` failed.`);
    process.exit(result.status ?? 1);
  }
}

if (!runs(PY, ["--version"])) {
  const base = ["python3.15", "python3"].find((cmd) => runs(cmd, ["--version"]));
  if (!base) {
    console.error("pipeline tests: no python3.15 or python3 on the PATH to make scripts/pipeline/.venv with.");
    process.exit(1);
  }
  console.log(`pipeline tests: making scripts/pipeline/.venv with ${base}`);
  run(base, ["-m", "venv", "--clear", VENV]);
}

const wanted = createHash("sha256").update(readFileSync(REQUIREMENTS)).digest("hex");
if (!existsSync(STAMP) || readFileSync(STAMP, "utf8").trim() !== wanted) {
  console.log("pipeline tests: installing scripts/pipeline/requirements.txt");
  run(PY, ["-m", "pip", "install", "--quiet", "--disable-pip-version-check", "-r", REQUIREMENTS]);
  writeFileSync(STAMP, `${wanted}\n`);
}

// `-p no:cacheprovider`: nothing written into the tree under test. `-rs`: every
// skip prints its reason, so one that stops being about the corpus shows.
// A fresh public clone has no journal_identity.py of its own: write it from the example.
ensureExtensionPoints(ROOT);
run(PY, ["--version"]);
// Files named on the command line (`bun scripts/dev/pipeline-tests.ts <file>…`)
// replace the whole suite: an installation's release runs its own files only,
// the public ones having passed in this repo's CI.
const targets = process.argv.slice(2);
run(PY, ["-m", "pytest", ...(targets.length > 0 ? targets : ["scripts/pipeline/tests"]), "-q", "-rs", "-p", "no:cacheprovider"]);
