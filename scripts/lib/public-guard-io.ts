/**
 * The public guard's I/O: the manifest, the decrypted denylist, the tree and
 * a pushed range. The rules themselves are in public-guard.ts.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  GENERIC_DETECTORS,
  inManifest,
  looksBinary,
  parseDenylist,
  parseManifest,
  scanText,
  type Detector,
  type Finding,
  type ManifestRule,
} from "./public-guard";

export const MANIFEST_PATH = "public-manifest.txt";
export const DENYLIST_PATH = "private/public-denylist.txt";

export function repoRoot(): string {
  return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
}

export function readManifest(root: string): ManifestRule[] {
  return parseManifest(readFileSync(join(root, MANIFEST_PATH), "utf8"));
}

export interface DenylistLoad {
  detectors: Detector[];
  /** What happened, for the report's header. */
  status: string;
  /** True when the denylist file is not there at all, so a scan is not a check. */
  missing?: boolean;
}

/**
 * Decrypts the denylist with sops. `PUBLIC_DENYLIST_FILE` names a plaintext
 * list instead (tests, or a reviewer without the key trying an entry).
 */
export function loadDenylist(root: string): DenylistLoad {
  return loadDenylistFile(join(root, DENYLIST_PATH), DENYLIST_PATH);
}

/**
 * The same, for a denylist at any path (the copy setup-hooks.sh installs).
 * `plaintext: false` ignores `PUBLIC_DENYLIST_FILE`, which would otherwise
 * replace the real list: the backstop and a publish that pushes use it.
 */
export function loadDenylistFile(path: string, label = path, { plaintext = true } = {}): DenylistLoad {
  const plain = plaintext ? process.env.PUBLIC_DENYLIST_FILE : undefined;
  if (plain) {
    const detectors = parseDenylist(readFileSync(plain, "utf8"));
    return { detectors, status: `plaintext ${plain}, ${detectors.length} rule group(s)` };
  }
  if (!existsSync(path)) return { detectors: [], status: `skipped: ${label} not found`, missing: true };
  const res = spawnSync("sops", ["--decrypt", "--input-type", "binary", "--output-type", "binary", path], {
    encoding: "utf8",
  });
  if (res.error) return { detectors: [], status: "skipped: sops is not installed" };
  if (res.status !== 0) {
    return { detectors: [], status: "skipped: sops could not decrypt it (no age key for its recipient?)" };
  }
  const detectors = parseDenylist(res.stdout);
  return { detectors, status: `decrypted, ${detectors.length} rule group(s)` };
}

export function trackedFiles(root: string): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 })
    .split("\0")
    .filter(Boolean);
}

export interface TreeScan {
  inside: string[];
  outside: string[];
  binary: string[];
  findings: Finding[];
}

export function scanTree(root: string, rules: ManifestRule[], detectors: Detector[]): TreeScan {
  const scan: TreeScan = { inside: [], outside: [], binary: [], findings: [] };
  for (const file of trackedFiles(root)) {
    if (!inManifest(rules, file)) {
      scan.outside.push(file);
      continue;
    }
    scan.inside.push(file);
    let buf: Buffer;
    try {
      buf = readFileSync(join(root, file));
    } catch {
      continue; // deleted in the working tree
    }
    if (looksBinary(buf)) {
      scan.binary.push(file);
      continue;
    }
    scan.findings.push(...scanText(file, buf.toString("utf8"), detectors));
  }
  return scan;
}

/**
 * What a range's own commits add: for each commit, the lines it adds to files
 * inside the manifest and its message (reported as file `commit <sha>`). Read
 * commit by commit, never as one diff of the two ends, so a merge of `main`
 * into a branch brings in nothing of `main`'s: a merge shows only what its
 * own resolution adds (`--diff-merges=remerge`).
 *
 * `notOn` names a remote: commits any of its branches already holds are left
 * out, so a push is checked for its new commits only. `true` leaves out what
 * any remote holds.
 */
export function scanRange(root: string, range: string, rules: ManifestRule[], detectors: Detector[], notOn?: string | true): Finding[] {
  const findings: Finding[] = [];
  const held = notOn === undefined ? [] : ["--not", notOn === true ? "--remotes" : `--remotes=${notOn}`];
  const log = execFileSync(
    "git",
    ["log", "--format=%x01%H%x00%B%x00", "-p", "--diff-merges=remerge", "--no-color", "--no-ext-diff", "-U0", range, ...held],
    { cwd: root, encoding: "utf8", maxBuffer: 256 << 20 },
  );
  for (const entry of log.split("\x01")) {
    const [sha, body, patch] = entry.split("\0");
    if (!sha || body === undefined) continue;
    let file: string | null = null;
    let lineNo = 0;
    for (const line of (patch ?? "").split("\n")) {
      if (line.startsWith("+++ ")) {
        const path = line.slice(4).replace(/^b\//, "");
        file = path === "/dev/null" || !inManifest(rules, path) ? null : path;
        continue;
      }
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
      if (hunk) {
        lineNo = Number(hunk[1]);
        continue;
      }
      if (file && line.startsWith("+")) {
        for (const f of scanText(file, line.slice(1), detectors)) findings.push({ ...f, line: lineNo });
        lineNo++;
      }
    }
    findings.push(...scanText(`commit ${sha.slice(0, 12)}`, body, detectors));
  }
  return findings;
}

export function allDetectors(denylist: DenylistLoad): Detector[] {
  return [...GENERIC_DETECTORS, ...denylist.detectors];
}
