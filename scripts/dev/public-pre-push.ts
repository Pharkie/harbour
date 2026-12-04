/**
 * The report-only public check on `git push` (run by scripts/pre-push, after
 * the public backstop). It prints what the push adds to public paths and what
 * in it the guard would find, and never blocks: nothing reaches the public
 * repo but `bun run public:publish` (docs/open-source-split.md, "Publishing").
 *
 * git hands the hook the remote's name (or its URL, for a push by URL) as its
 * first argument, and one line per ref on stdin:
 *   <local ref> <local sha> <remote ref> <remote sha>
 *
 * Only the push's own new commits are read: one a branch of the remote
 * already holds (all of `main`, after a merge of it) is left out.
 */
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { parseManifest, summarise, type Finding } from "../lib/public-guard";
import { allDetectors, DENYLIST_PATH, loadDenylist, MANIFEST_PATH, readManifest, repoRoot, scanRange } from "../lib/public-guard-io";
import { allowed } from "./public-check";

const ZERO = /^0+$/;

/** Where the denylist lives: this checkout, or (for a submodule) the repo around it. */
function denylistRoot(root: string): string {
  if (existsSync(join(root, DENYLIST_PATH))) return root;
  try {
    const outer = execFileSync("git", ["rev-parse", "--show-superproject-working-tree"], { cwd: root, encoding: "utf8" }).trim();
    if (outer && existsSync(join(outer, DENYLIST_PATH))) return outer;
  } catch {
    // not a submodule
  }
  return root;
}

/** What the push adds that the guard would find, as lines to print. `remote` is the hook's first argument. */
export function reportPush(root: string, refs: string, remote?: string): string[] {
  // A push by URL names no remote: leave out what any remote holds.
  const notOn = remote && /^[\w.-]+$/.test(remote) ? remote : true;
  // A checkout with no manifest is a public tree: every file in it is public.
  const rules = existsSync(join(root, MANIFEST_PATH)) ? readManifest(root) : parseManifest("*\n**");
  const detectors = allDetectors(loadDenylist(denylistRoot(root)));
  const report: string[] = [];
  const findings: Finding[] = [];
  const ranges: string[] = [];
  for (const [localRef, localSha, , remoteSha] of refs.split("\n").map((l) => l.trim().split(/\s+/))) {
    if (!localSha || ZERO.test(localSha)) continue; // a delete sends nothing
    // A new branch is compared with origin/main; an existing one with what the remote had.
    const base = !remoteSha || ZERO.test(remoteSha) ? "origin/main" : remoteSha;
    const range = `${base}..${localSha}`;
    try {
      findings.push(...scanRange(root, range, rules, detectors, notOn));
      ranges.push(range);
    } catch (e) {
      report.push(`public check (report only, push continues): ${localRef} was not checked (${(e as Error).message.split("\n")[0]}).`);
    }
  }
  const kept = findings.filter((f) => !allowed(f));
  if (kept.length > 0) {
    const counts = summarise(kept)
      .map((s) => `${s.category} ${s.hits}`)
      .join(", ");
    report.push(`public check (report only, push continues): ${kept.length} finding(s) in what will go public: ${counts}.`);
    for (const f of kept.slice(0, 10)) report.push(`  ${f.file}:${f.line}  ${f.category}`);
    if (kept.length > 10) report.push(`  ... and ${kept.length - 10} more`);
    if (ranges[0]) report.push(`  Detail: bun run public:check --full --diff ${ranges[0]} --not-on ${notOn === true ? "any" : notOn}`);
  }
  return report;
}

if (import.meta.main) {
  const input = await new Response(Bun.stdin.stream()).text();
  try {
    for (const line of reportPush(repoRoot(), input, process.argv[2])) console.error(line);
  } catch {
    // report only: a check that fails never stops a push
  }
  process.exit(0);
}
