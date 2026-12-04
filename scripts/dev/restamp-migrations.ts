// Move this branch's own migrations above origin/main's newest, after a merge.
//
//   git fetch origin && git merge origin/main
//   bun run db:restamp
//
// Run it whether `_journal.json` merged cleanly or is sitting in conflict. It
// takes origin/main's journal as it stands, appends every migration file main
// does not have in the order the branch had them, re-stamps any whose `when` is
// not above main's tail (`max(now, previous + 1)`, the rule `db:new` uses), and
// renames each re-stamped file to match. Then it rewrites plain mentions of an
// old tag elsewhere in the repo and names anything it would not touch.
//
// WHY: drizzle skips a `when` below the newest one a database has applied, in
// silence. A branch that authored before main's latest migration and lands
// after it never runs anywhere, production included. The long note is in
// scripts/lib/migration-restamp.ts, which holds the logic.
//
// Never touches an entry origin/main already has — that has run on production
// (tests/unit/migrations-immutability.test.ts).
//
// STACKED BRANCHES: the branch's own migrations are those absent from its BASE.
// `--base <ref>` names it; without one, a branch whose open PR is based on a
// branch other than main uses `origin/<that base>` and says so. The base's
// migrations that main lacks are left as they are, for that PR to re-stamp.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { formatJournal, hasConflictMarkers, parseRestampArgs, planRestamp, rewriteTag, type Journal } from "../lib/migration-restamp.js";

const USAGE = `Usage: bun run db:restamp [--base <ref>]

Run after merging origin/main. Moves this branch's own migrations above
origin/main's newest, renaming their files to match.

  --base <ref>  The branch this one is stacked on. Its migrations that
                origin/main lacks are left as they are; this branch's go after
                them. Default: origin/<base> of this branch's open PR when that
                is not main, else origin/main.
  -h, --help    Print this and exit.`;

// Before anything reads git: `--help` must never run the command.
const args = parseRestampArgs(process.argv.slice(2));
if ("error" in args) {
  console.error(`${args.error}\n\n${USAGE}`);
  process.exit(2);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const MIGRATIONS = "src/db/migrations";
const JOURNAL = `${MIGRATIONS}/meta/_journal.json`;
const MAIN = "origin/main";
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();

function git(args: string[], opts: { allowFail?: boolean } = {}): string | null {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    if (opts.allowFail) return null;
    throw err;
  }
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** The base of this branch's open PR, when it has one and gh can say; else null. */
function prBase(): string | null {
  try {
    const out = execFileSync("gh", ["pr", "view", "--json", "baseRefName,state"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 });
    const pr = JSON.parse(out) as { baseRefName?: string; state?: string };
    return pr.state === "OPEN" && pr.baseRefName ? pr.baseRefName : null;
  } catch {
    return null; // no gh, not logged in, offline, or no PR for this branch
  }
}

let baseRef = args.base ?? MAIN;
if (args.base === null) {
  const stackedOn = prBase();
  if (stackedOn !== null && stackedOn !== "main") {
    baseRef = `origin/${stackedOn}`;
    console.log(`This branch's PR is stacked on ${stackedOn}, so its own migrations are those ${baseRef} lacks (--base overrides).`);
  }
}

// ── main (and the base) have to be IN this checkout, or their entries name
// files that are not ──
const mergeHead = git(["rev-parse", "--quiet", "--verify", "MERGE_HEAD"], { allowFail: true })?.trim();
const isAncestor = (ref: string, of: string) => git(["merge-base", "--is-ancestor", ref, of], { allowFail: true }) !== null;
for (const ref of baseRef === MAIN ? [MAIN] : [MAIN, baseRef]) {
  if (git(["rev-parse", "--quiet", "--verify", `${ref}^{commit}`], { allowFail: true }) === null) {
    fail(`No ${ref} here. Run \`git fetch origin\` first.`);
  }
  if (!isAncestor(ref, "HEAD") && !(mergeHead && isAncestor(ref, mergeHead))) {
    fail(`${ref} is not merged into this branch, so there is nothing to put its migrations after.\nRun \`git merge ${ref}\` first, then \`bun run db:restamp\`.`);
  }
}

const main = JSON.parse(git(["show", `${MAIN}:${JOURNAL}`])!) as Journal;
const base = baseRef === MAIN ? main : (JSON.parse(git(["show", `${baseRef}:${JOURNAL}`])!) as Journal);
const journalPath = join(root, JOURNAL);
const working = existsSync(journalPath) ? readFileSync(journalPath, "utf8") : "";
const conflicted = (git(["ls-files", "-u", "--", JOURNAL]) ?? "").trim() !== "" || hasConflictMarkers(working);

// Where the branch's entries can be read from, first match winning. The
// conflict stages matter when a hand-resolution has already mangled the file.
const sources = [working];
if (conflicted) for (const stage of [":2", ":3"]) sources.push(git(["show", `${stage}:${JOURNAL}`], { allowFail: true }) ?? "");
sources.push(git(["show", `HEAD:${JOURNAL}`], { allowFail: true }) ?? "");

const files = readdirSync(join(root, MIGRATIONS))
  .filter((f) => f.endsWith(".sql"))
  .map((f) => f.slice(0, -".sql".length));

const plan = planRestamp(main, files, sources, Date.now(), base);
const refs = baseRef === MAIN ? MAIN : `${MAIN} or ${baseRef}`;
if (plan.unmerged.length > 0) {
  fail(`The journal on ${refs} names ${plan.unmerged.length} migration(s) this checkout does not have, first ${plan.unmerged[0]}.\nFinish merging ${refs}, then run \`bun run db:restamp\` again.`);
}

const next = formatJournal(plan.journal);
const tail = main.entries.at(-1)!;
const belowMain = plan.inherited.filter((i) => i.belowMain).map((i) => i.entry.tag);
// The base PR's to fix, not this command's; named, because until it is fixed
// this branch's gate fails on it too.
const noteBelowMain = () => {
  if (belowMain.length > 0) {
    console.log(`${baseRef}'s ${belowMain.join(", ")} sits at or below ${MAIN}'s newest: that PR must merge main and run \`bun run db:restamp\`, then this branch merges it again.`);
  }
};
if (!conflicted && next === working && plan.renames.length === 0) {
  console.log(
    plan.own.length === 0
      ? `Nothing to restamp: this branch has no migrations of its own; the journal matches ${refs}.`
      : `Nothing to restamp: this branch's ${plan.own.length} migration(s) already sit above ${MAIN}'s newest, ${tail.tag}${plan.inherited.length > 0 ? `, and after ${baseRef}'s` : ""}.`,
  );
  noteBelowMain();
  process.exit(0);
}

// ── move the files ──────────────────────────────────────────────────────────
for (const { to } of plan.renames) {
  if (existsSync(join(root, MIGRATIONS, `${to}.sql`))) fail(`${MIGRATIONS}/${to}.sql already exists; not overwriting it. Nothing has been changed.`);
}
for (const { from, to } of plan.renames) {
  const [src, dst] = [`${MIGRATIONS}/${from}.sql`, `${MIGRATIONS}/${to}.sql`];
  // A migration not yet committed is not in the index, and `git mv` refuses it.
  if (git(["ls-files", "--error-unmatch", "--", src], { allowFail: true }) !== null) git(["mv", "--", src, dst]);
  else renameSync(join(root, src), join(root, dst));
}

writeFileSync(journalPath, next);
// Staged with the renames `git mv` has already staged, so the two cannot be
// committed apart; and staging is what marks a conflicted journal resolved.
git(["add", "--", JOURNAL]);

console.log(`Journal rebuilt on ${MAIN}'s ${main.entries.length} entries (newest ${tail.tag}), then:`);
for (const { entry } of plan.inherited) console.log(`  idx ${entry.idx}  ${entry.tag} (${baseRef}'s, left as it is)`);
for (const { from, entry, before } of plan.own) {
  const moved = from !== entry.tag ? `${from} → ${entry.tag}` : `${entry.tag} (kept)`;
  const when = before !== null && before !== entry.when ? `, when ${before} → ${entry.when}` : "";
  console.log(`  idx ${entry.idx}  ${moved}${when}`);
}
if (conflicted) console.log(`Marked ${JOURNAL} resolved.`);
noteBelowMain();

// ── the old tags anywhere else ──────────────────────────────────────────────
// `git grep` over tracked AND untracked files (ignored ones excluded), text only.
const mentions = (needle: string): string[] =>
  (git(["grep", "-l", "-I", "--untracked", "-F", "-e", needle], { allowFail: true }) ?? "").split("\n").filter(Boolean);

const rewritten: string[] = [];
const handCheck = new Map<string, string>();
for (const { from, to } of plan.renames) {
  for (const path of mentions(from)) {
    if (path === JOURNAL) continue;
    const { text, count } = rewriteTag(readFileSync(join(root, path), "utf8"), from, to);
    if (count === 0) continue;
    writeFileSync(join(root, path), text);
    rewritten.push(path);
    console.log(`  ${path}: ${count} mention(s) of ${from} rewritten`);
  }
  // What is left is not a plain reference: the timestamp on its own, or the tag
  // inside a longer word. Named, never guessed at.
  const stamp = /^\d{8}T\d{6}/.exec(from)?.[0];
  if (!stamp) continue;
  for (const path of mentions(stamp)) if (path !== JOURNAL && !handCheck.has(path)) handCheck.set(path, `still says ${stamp} (was ${from})`);
}
if (handCheck.size > 0) {
  console.log(`Check by hand; these name an old timestamp in a way this does not rewrite:`);
  for (const [path, why] of handCheck) console.log(`  ${path}: ${why}`);
}
if (rewritten.length > 0) console.log(`The ${rewritten.length} file(s) with rewritten mentions are NOT staged. Stage them by path.`);
console.log(`Then rebuild this checkout's development database from the migrations: one built before this no longer matches the journal.`);
