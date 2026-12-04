#!/usr/bin/env bun
/**
 * Check internal markdown links across every tracked doc.
 *
 * `check-doc-links.sh` is a thin shim that calls this. The rules below keep the
 * places where they diverge from GitHub's real anchor algorithm, so a commit
 * that passes keeps passing.
 *
 * 🛑 WHY ONE PROCESS. A shell loop that runs once per LINE of every tracked
 * markdown file, spawning a five-process pipeline (`echo | grep -o | sed | sed
 * | sed`) each time plus an interpreter per link, forks over a hundred thousand
 * times per hook run: fork-bound, not compute-bound.
 *
 * That is survivable on an idle machine and is not what this repo does: a dozen
 * Claude sessions work in parallel worktrees and all run the same full-repo walk
 * at once, and under that load a forking version runs for half an hour and
 * more. This version does the same work in one process with no forking.
 *
 * 🛑 AND WHY IT STILL WALKS THE WHOLE REPO rather than just the staged files.
 * A link breaks in two ways: the link is edited, or the TARGET moves. Only the
 * first is visible in the staged set — renaming `docs/finance/` to
 * `docs/committee/` breaks links in files the rename never touches. Scoping to
 * staged markdown would have made the hook fast by making it miss exactly the
 * case that is hardest to spot by eye. Once the walk costs milliseconds there is
 * nothing to buy by narrowing it, so the full check stays.
 */

import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

/**
 * Convert a markdown heading line to the anchor id this checker recognises.
 *
 * Ported from the bash `_heading_to_anchor`, which piped a heading through
 * `sed` to strip the leading hashes, `tr` to lowercase it, `sed` to delete every
 * character outside [a-z0-9 _-], and `sed` to turn spaces into hyphens.
 *
 * 🛑 This is deliberately NOT GitHub's algorithm. GitHub keeps non-ASCII
 * characters and strips a different punctuation set; this strips everything
 * outside [a-z0-9 _-], so an accented or emoji heading anchors differently here
 * than it does on github.com. Reproduced as-is because changing it would fail
 * commits that pass today — fix it as its own change, with the links updated in
 * the same commit, not as a side effect of making the hook fast.
 */
export function headingToAnchor(heading: string): string {
  return heading
    .replace(/^#* */, "")
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, "")
    .replace(/ /g, "-");
}

/**
 * Every anchor id a markdown file offers.
 *
 * Ported from `_get_file_anchors`, which greps `^#{1,6} ` over the raw file.
 * Note it does NOT skip fenced code blocks — a `# comment` line inside a shell
 * example contributes an anchor. Preserved: it only ever makes the check more
 * permissive, so nothing that passes today starts failing.
 */
export function fileAnchors(content: string): Set<string> {
  const anchors = new Set<string>();
  for (const line of content.split("\n")) {
    if (/^#{1,6} /.test(line)) anchors.add(headingToAnchor(line));
  }
  return anchors;
}

/**
 * Pull every `](target)` out of one line.
 *
 * The bash used `grep -o ']([^)]*)'`, so a target may not contain `)` and a
 * link title (`](path "Title")`) is captured raw as part of the target. Both
 * preserved.
 */
export function extractTargets(line: string): string[] {
  // `?? ""` only to satisfy noUncheckedIndexedAccess — group 1 always
  // participates in a match of this pattern, so it is never actually undefined.
  return [...line.matchAll(/\]\(([^)]*)\)/g)].map((m) => m[1] ?? "");
}

const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp"];

export interface DocLinkError {
  file: string;
  line: number;
  message: string;
}

/** Filesystem access, injected so the unit tests can drive fixtures in memory. */
export interface Filesystem {
  read(absolutePath: string): string | null;
  exists(absolutePath: string): boolean;
}

export const realFilesystem: Filesystem = {
  read(absolutePath) {
    try {
      return readFileSync(absolutePath, "utf8");
    } catch {
      return null;
    }
  },
  exists: (absolutePath) => existsSync(absolutePath),
};

/**
 * Check every link in `files` (repo-relative markdown paths) and return the
 * broken ones, in file-then-line order.
 */
export function checkDocLinks(
  repoRoot: string,
  files: string[],
  fs: Filesystem = realFilesystem,
): DocLinkError[] {
  const errors: DocLinkError[] = [];

  // Target files are read once however many links point at them. The bash
  // re-read and re-shelled out for each anchor link separately.
  const anchorCache = new Map<string, Set<string>>();
  const anchorsOf = (absolutePath: string): Set<string> => {
    let anchors = anchorCache.get(absolutePath);
    if (!anchors) {
      const content = fs.read(absolutePath);
      anchors = content === null ? new Set<string>() : fileAnchors(content);
      anchorCache.set(absolutePath, anchors);
    }
    return anchors;
  };

  for (const mdFile of files) {
    const content = fs.read(path.join(repoRoot, mdFile));
    if (content === null) continue;

    const fileDir = path.posix.dirname(mdFile);
    let inCodeBlock = false;
    let lineNum = 0;

    for (const line of content.split("\n")) {
      lineNum++;

      // A fence line toggles the block and is never itself scanned.
      if (line.startsWith("```")) {
        inCodeBlock = !inCodeBlock;
        continue;
      }
      if (inCodeBlock) continue;

      for (const target of extractTargets(line)) {
        if (!target) continue;

        if (/^(https?:\/\/|mailto:)/.test(target)) continue;
        if (IMAGE_EXTENSIONS.some((ext) => target.endsWith(ext))) continue;

        const hash = target.indexOf("#");
        const targetFile = hash === -1 ? target : target.slice(0, hash);
        const targetAnchor = hash === -1 ? "" : target.slice(hash + 1);

        if (!targetFile && !targetAnchor) continue;

        // Only markdown targets are checked. A link to a .ts/.sh/.yml file is
        // skipped here — see the note in the shim about that gap.
        if (targetFile && !targetFile.endsWith(".md")) continue;

        const checkFile = targetFile
          ? path.posix.normalize(path.posix.join(fileDir, targetFile))
          : mdFile;
        const absolute = path.join(repoRoot, checkFile);

        if (targetFile && !fs.exists(absolute)) {
          errors.push({
            file: mdFile,
            line: lineNum,
            message: `broken link to '${targetFile}' (file not found)`,
          });
          continue;
        }

        if (targetAnchor && !anchorsOf(absolute).has(targetAnchor)) {
          errors.push({
            file: mdFile,
            line: lineNum,
            message: `broken anchor '#${targetAnchor}' in '${path.basename(checkFile)}'`,
          });
        }
      }
    }
  }

  return errors;
}

/** Tracked markdown files, matching the bash `git ls-files '*.md' | grep -v '^node_modules/'`. */
export function trackedMarkdown(repoRoot: string): string[] {
  const out = execFileSync("git", ["ls-files", "*.md"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out
    .split("\n")
    .filter((f) => f && !f.startsWith("node_modules/"));
}

function main(): void {
  const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  }).trim();

  const files = trackedMarkdown(repoRoot);
  if (files.length === 0) {
    console.log("    SKIP: No markdown files found");
    process.exit(0);
  }

  const errors = checkDocLinks(repoRoot, files);
  for (const e of errors) {
    console.log(`    ERROR: ${e.file}:${e.line} — ${e.message}`);
  }

  if (errors.length === 0) {
    console.log("    OK: All internal doc links valid");
    process.exit(0);
  }
  process.exit(1);
}

if (import.meta.main) main();
