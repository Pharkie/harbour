/**
 * Point the JATS reader at every real JATS file and see what breaks.
 *
 *   bun scripts/dev/check-jats.ts                      # the uploads volume
 *   bun scripts/dev/check-jats.ts --dir=/path/to/files
 *
 * 🛑 WHY THIS IS A SCRIPT AND NOT ONLY A UNIT TEST. lib/jats.ts is a parser I
 * wrote, and a test whose fixtures I also wrote proves the two agree with each
 * other — which is the exact failure the reality-check rule in CLAUDE.md is
 * about. The corpus is 1,425 real files produced by a pipeline nobody here
 * controls the history of, and they are the only honest input.
 *
 * It exits non-zero if any article comes back with no title or no author, and
 * prints the distribution of everything else so a change in the pipeline's
 * output shows up as a number moving rather than as a silent import.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { env } from "../../src/lib/env.js";
import { parseJats } from "../../src/lib/jats.js";

const args = process.argv.slice(2);
const flag = (n: string): string | undefined => args.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=");
const root = flag("dir") ?? join(env("STORAGE_DIR") ?? "/data/uploads", "journal");

const files: string[] = [];
const walk = async (dir: string, depth = 0): Promise<void> => {
  if (depth > 4) return;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) await walk(p, depth + 1);
    else if (entry.name.endsWith(".xml")) files.push(p);
  }
};

try {
  await stat(root);
} catch {
  console.error(`No such directory: ${root}\nPass --dir=… or set STORAGE_DIR.`);
  process.exit(1);
}
await walk(root);

if (!files.length) {
  console.error(`No .xml files under ${root} — nothing to check, which is itself a failure.`);
  process.exit(1);
}

let noTitle = 0;
let noAuthor = 0;
let withDoi = 0;
let withAbstract = 0;
let withPages = 0;
let withKeywords = 0;
let withRefs = 0;
let refTotal = 0;
let refWithDoi = 0;
let withOrcid = 0;
let threw = 0;
const problems: string[] = [];

for (const f of files) {
  const xml = await readFile(f, "utf8");
  try {
    const a = parseJats(xml);
    if (!a.title) {
      noTitle++;
      if (problems.length < 20) problems.push(`no title:  ${f}`);
    }
    if (!a.authors.length) {
      noAuthor++;
      if (problems.length < 20) problems.push(`no author: ${f}`);
    }
    if (a.doi) withDoi++;
    if (a.abstract) withAbstract++;
    if (a.firstPage != null) withPages++;
    if (a.keywords.length) withKeywords++;
    if (a.references.length) withRefs++;
    refTotal += a.references.length;
    refWithDoi += a.references.filter((r) => r.doi).length;
    if (a.authors.some((x) => x.orcid)) withOrcid++;
  } catch (e) {
    threw++;
    if (problems.length < 20) problems.push(`THREW:     ${f} — ${e instanceof Error ? e.message : String(e)}`);
  }
}

const pc = (n: number): string => `${((n / files.length) * 100).toFixed(1)}%`;
console.log(`Parsed ${files.length} JATS files from ${root}\n`);
console.log(`  title            ${files.length - noTitle} (${pc(files.length - noTitle)})`);
console.log(`  ≥1 author        ${files.length - noAuthor} (${pc(files.length - noAuthor)})`);
console.log(`  DOI              ${withDoi} (${pc(withDoi)})`);
console.log(`  abstract         ${withAbstract} (${pc(withAbstract)})`);
console.log(`  page numbers     ${withPages} (${pc(withPages)})   ← journal_articles.first_page / last_page`);
console.log(`  keywords         ${withKeywords} (${pc(withKeywords)})   ← journal_articles.keywords`);
console.log(`  an ORCID iD      ${withOrcid} (${pc(withOrcid)})`);
console.log(`  references       ${withRefs} (${pc(withRefs)}), ${refTotal} total, ${refWithDoi} with a DOI`);

if (problems.length) {
  console.log(`\nProblems (first ${problems.length}):`);
  for (const p of problems) console.log(`  ${p}`);
}

const failed = noTitle + noAuthor + threw;
if (failed) {
  console.log(`\n❌ ${failed} file(s) could not be read well enough to import.`);
  process.exit(1);
}
console.log(`\n✅ Every file yielded a title and at least one author.`);
process.exit(0);
