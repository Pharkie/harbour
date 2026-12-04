import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

// A check that finds something must fail the hook. Written as
// `if check_env_vars; then ...OK...; fi` followed by a separate
// `if [[ $? -ne 0 ]]; then ((ERRORS++)); fi`, the env-var check prints its
// ERRORs and still lets the hook report "PASSED: All checks passed" and exit 0:
// $? there is the status of the if STATEMENT (0 when the condition is false and
// there is no else), never the function's.
//
// So this runs the REAL hook script against a throwaway git repo and asserts on
// its exit code, not on its wording. Both directions matter: a check that cannot
// fail is worthless, and one that cannot pass gets bypassed with --no-verify.
//
// ggshield is stubbed on PATH rather than left to chance — it is installed on
// the developer machines and absent on CI, and a hook whose result depended on
// which of those was running would be a flaky test about nothing.

const REPO_ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();

const COMPOSE = ["services:", "  app:", "    image: example", "    environment:", "      FOO: ${FOO_TOKEN}", ""].join(
  "\n",
);

let stubBin: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=Test", ...args], { cwd, encoding: "utf8" });
}

/** Run the hook the way git does, and hand back what a developer would see. */
function runHook(cwd: string, extraEnv: NodeJS.ProcessEnv = {}): { status: number; output: string } {
  const r = spawnSync("bash", ["scripts/pre-commit"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ""}`, ...extraEnv },
  });
  return { status: r.status ?? -1, output: `${r.stdout}${r.stderr}` };
}

/** Rewrite .env.example, then stage something so the hook doesn't early-exit. */
function stageWith(cwd: string, exampleContents: string | null): void {
  const example = join(cwd, ".env.example");
  if (exampleContents === null) rmSync(example, { force: true });
  else writeFileSync(example, exampleContents);
  writeFileSync(join(cwd, "note.txt"), `touched ${exampleContents?.length ?? -1}\n`);
  git(cwd, "add", "note.txt");
}

/**
 * A throwaway repo holding the hook, the checks it sources, and one compose
 * file. `remote` decides whether it has an origin/main to compare against —
 * which is the whole difference between "you never documented this" and "your
 * branch is behind", and therefore between two opposite pieces of advice.
 */
function makeFixture(remote: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "harbour-pre-commit-"));
  git(dir, "init", "--initial-branch=main");

  // Only the hook and the checks it sources — not the whole 1.6 MB scripts/.
  mkdirSync(join(dir, "scripts"), { recursive: true });
  cpSync(join(REPO_ROOT, "scripts/pre-commit"), join(dir, "scripts/pre-commit"));
  cpSync(join(REPO_ROOT, "scripts/lib"), join(dir, "scripts/lib"), { recursive: true });

  // deploy/docker-compose.yml → .env.example is the mapping the check already
  // holds in _env_example_for(); FOO_TOKEN stands in for the twelve real ones.
  mkdirSync(join(dir, "deploy"), { recursive: true });
  writeFileSync(join(dir, "deploy/docker-compose.yml"), COMPOSE);
  writeFileSync(join(dir, ".env.example"), "FOO_TOKEN=\n");
  writeFileSync(join(dir, "note.txt"), "seed\n");

  // Tracked, not staged: check_env_vars reads `git ls-files`, and staging a
  // .yml would drag the YAML check into a test that is not about it.
  git(dir, "add", ".");
  git(dir, "commit", "-m", "fixture");

  if (remote) {
    const bare = `${dir}-origin.git`;
    execFileSync("git", ["init", "--bare", "--initial-branch=main", bare], { encoding: "utf8" });
    git(dir, "remote", "add", "origin", bare);
    git(dir, "push", "-q", "origin", "main");
    git(dir, "fetch", "-q", "origin");
  }
  return dir;
}

const dirs: string[] = [];

beforeAll(() => {
  const stubHome = mkdtempSync(join(tmpdir(), "harbour-pre-commit-stub-"));
  dirs.push(stubHome);
  stubBin = join(stubHome, "bin");
  mkdirSync(stubBin);
  const ggshield = join(stubBin, "ggshield");
  writeFileSync(ggshield, "#!/bin/sh\nexit 0\n");
  chmodSync(ggshield, 0o755);
});

afterAll(() => {
  for (const d of dirs) {
    rmSync(d, { recursive: true, force: true });
    rmSync(`${d}-origin.git`, { recursive: true, force: true });
  }
});

describe("pre-commit hook, on a repo with no origin", () => {
  let tmp: string;
  beforeAll(() => {
    tmp = makeFixture(false);
    dirs.push(tmp);
  });

  it("passes when every compose variable is documented", () => {
    stageWith(tmp, "FOO_TOKEN=\n");
    const { status, output } = runHook(tmp);

    expect(output).toContain("OK: 1 compose file(s) checked");
    expect(output).toContain("PASSED");
    expect(status).toBe(0);
  });

  it("BLOCKS the commit when a compose variable is undocumented", () => {
    stageWith(tmp, "SOMETHING_ELSE=\n");
    const { status, output } = runHook(tmp);

    // The ERROR comes with a failing exit code, not beside a PASSED.
    expect(output).toContain("not documented anywhere");
    expect(output).toContain("- FOO_TOKEN");
    expect(output).toContain("BLOCKED");
    expect(output).not.toContain("PASSED");
    expect(status).toBe(1);
  });

  it("BLOCKS the commit when a compose file's .env.example is missing", () => {
    stageWith(tmp, null);
    const { status, output } = runHook(tmp);

    expect(output).toContain("ERROR: .env.example is missing");
    expect(status).toBe(1);
  });
});

// The advice, not the detection. A branch that is merely BEHIND main sees
// everything on main as missing, and "add them to the .env.example" would send
// it to hand-write entries that already exist, into a file main has changed,
// which manufactures conflicts. Check 1 blocks, so that session cannot commit
// at all until it follows whichever instruction it was given, and the two
// must not be confused.
describe("pre-commit hook, on a branch behind origin/main", () => {
  let tmp: string;
  beforeAll(() => {
    tmp = makeFixture(true);
    dirs.push(tmp);
  });

  it("says merge, not hand-write, when the variable exists on origin/main", () => {
    stageWith(tmp, "SOMETHING_ELSE=\n");
    const { status, output } = runHook(tmp);

    expect(output).toContain("this branch is behind");
    expect(output).toContain("- FOO_TOKEN");
    expect(output).toContain("git merge origin/main");
    expect(output).not.toContain("not documented anywhere");
    expect(status).toBe(1);
  });

  it("says merge when the whole .env.example exists on origin/main", () => {
    stageWith(tmp, null);
    const { status, output } = runHook(tmp);

    expect(output).toContain("EXISTS on origin/main");
    expect(output).toContain("git merge origin/main");
    expect(status).toBe(1);
  });

  it("still says document it for a variable that is on no branch", () => {
    writeFileSync(join(tmp, "deploy/docker-compose.yml"), COMPOSE.replace("${FOO_TOKEN}", "${BRAND_NEW_VAR}"));
    // Committed, not staged: a staged .yml would pull the YAML check into a
    // test that is not about it, and that check needs a parser this fixture has
    // no node_modules for.
    git(tmp, "add", "deploy/docker-compose.yml");
    git(tmp, "commit", "-m", "new var");
    stageWith(tmp, "FOO_TOKEN=\n");
    const { status, output } = runHook(tmp);

    expect(output).toContain("not documented anywhere");
    expect(output).toContain("- BRAND_NEW_VAR");
    expect(output).not.toContain("this branch is behind");
    expect(status).toBe(1);
  });
});

describe("pre-commit hook, the harbour/ gitlink", () => {
  const PIN_A = "a".repeat(40);
  const PIN_B = "b".repeat(40);
  let tmp: string;
  const setPin = (sha: string) => execFileSync("git", ["update-index", "--add", "--cacheinfo", `160000,${sha},harbour`], { cwd: tmp });

  beforeAll(() => {
    tmp = makeFixture(false);
    dirs.push(tmp);
    setPin(PIN_A);
    git(tmp, "commit", "-m", "pin harbour");
  });

  it("refuses a commit that stages a changed pin (git commit -a does)", () => {
    setPin(PIN_B);
    const { status, output } = runHook(tmp);
    expect(output).toContain("stages the harbour/ gitlink");
    expect(status).toBe(1);
  });

  it("lets the lander's pin commit through (the marker assemble sets)", () => {
    const { status, output } = runHook(tmp, { HARBOUR_PIN_COMMIT: "1" });
    expect(output).not.toContain("stages the harbour/ gitlink");
    expect(status).toBe(0);
  });

  it("does nothing when the gitlink is not staged", () => {
    git(tmp, "reset", "-q", "--", "harbour");
    stageWith(tmp, "FOO_TOKEN=\n");
    const { status, output } = runHook(tmp);
    expect(output).not.toContain("gitlink");
    expect(status).toBe(0);
  });
});

describe("pre-commit hook, the gitlink check in a merge and on a broken index", () => {
  const PIN_A = "a".repeat(40);
  const PIN_B = "b".repeat(40);
  const PIN_C = "c".repeat(40);
  let tmp: string;
  const setPin = (sha: string) => execFileSync("git", ["update-index", "--add", "--cacheinfo", `160000,${sha},harbour`], { cwd: tmp });

  beforeAll(() => {
    tmp = makeFixture(false);
    dirs.push(tmp);
    setPin(PIN_A);
    writeFileSync(join(tmp, "conflict.txt"), "base\n");
    git(tmp, "add", "conflict.txt");
    git(tmp, "commit", "-m", "pin harbour");
    git(tmp, "switch", "-q", "-c", "side");
    writeFileSync(join(tmp, "conflict.txt"), "side\n");
    git(tmp, "commit", "-qam", "side edit");
    git(tmp, "switch", "-q", "main");
    setPin(PIN_B);
    writeFileSync(join(tmp, "conflict.txt"), "main\n");
    git(tmp, "add", "conflict.txt");
    git(tmp, "commit", "-m", "main moves the pin");
    git(tmp, "switch", "-q", "side");
    // `git merge main` conflicts on the file and brings main's new pin. It needs
    // an identity even when it stops on the conflict: a GitHub runner has none
    // (the merge died with "unable to auto-detect email address", so no merge
    // was ever in progress), a developer's machine has a global one.
    const merge = spawnSync(
      "git",
      ["-c", "user.email=t@example.com", "-c", "user.name=Test", "merge", "--no-edit", "main"],
      { cwd: tmp, encoding: "utf8" },
    );
    if (merge.status !== 1) throw new Error(`the fixture merge should stop on a conflict: ${merge.stdout}${merge.stderr}`);
  });

  it("lets a conflicted merge that brings the other parent's pin through", () => {
    writeFileSync(join(tmp, "conflict.txt"), "resolved\n");
    git(tmp, "add", "conflict.txt");
    expect(execFileSync("git", ["ls-files", "-s", "harbour"], { cwd: tmp, encoding: "utf8" })).toContain(PIN_B);
    const { status, output } = runHook(tmp);
    expect(output).not.toContain("harbour/");
    expect(status).toBe(0);
  });

  it("refuses a merge that stages a pin neither parent holds, with a hint that keeps a parent's pin", () => {
    setPin(PIN_C);
    const { status, output } = runHook(tmp);
    expect(output).toContain("neither parent");
    expect(output).not.toContain("restore --staged");
    expect(status).toBe(1);
  });

  it("fails closed when git cannot read the index", () => {
    git(tmp, "merge", "--abort");
    writeFileSync(join(tmp, ".git", "index"), "not an index");
    const { status, output } = runHook(tmp);
    expect(output).toContain("could not read the staged changes");
    expect(status).toBe(1);
  });
});
