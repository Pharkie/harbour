import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

// EVERY SECTION GATE SAYS WHICH LEVEL IT MEANS.
//
// A level that defaulted to "read" would let any role holding read without
// write on a section send a campaign, delete an issue or deposit a DOI
// (docs/staff-permissions.md §2.3). So the level is required, and tsc refuses
// a call without one. This test says the same thing in words a reader can
// find, and covers the per-event gates in services/event-access.ts, whose
// level is required for the same reason.
//
// It reads the code with the TypeScript parser rather than a regex: a comment
// that quotes `assertSection(actor, "emails")` is not a call, and a glob in a
// string ("src/**/*.ts") would open a block comment for a regex.

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

/** The gates whose third argument is the level. `assertCan` is the
 *  capability gate; its levels are read and edit. */
const GATES = new Set(["assertSection", "assertEventAccess", "assertTicketAccess", "assertReminderAccess", "assertRecordingAccess", "assertCan"]);
const LEVELS = (gate: string): string[] => (gate === "assertCan" ? ["read", "edit"] : ["read", "write"]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|astro)$/.test(name)) out.push(p);
  }
  return out;
}

/** An .astro file's frontmatter, where its server code lives; other files whole. */
function codeOf(path: string): string {
  const text = readFileSync(path, "utf8");
  if (!path.endsWith(".astro")) return text;
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return m ? m[1]! : "";
}

type Call = { file: string; line: number; name: string; args: readonly ts.Expression[]; fn: string | null };

/** Every call to a gate in `file`, with the name of the top-level function or
 *  `export const` it sits in. */
function gateCalls(path: string): Call[] {
  const code = codeOf(path);
  if (![...GATES].some((g) => code.includes(g))) return [];
  const file = relative(SRC, path).split(sep).join("/");
  const sf = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: Call[] = [];
  const visit = (node: ts.Node, fn: string | null): void => {
    let here = fn;
    if (ts.isFunctionDeclaration(node) && node.name && node.parent === sf) here = node.name.text;
    if (ts.isVariableStatement(node) && node.parent === sf) {
      const decl = node.declarationList.declarations[0];
      if (decl && ts.isIdentifier(decl.name)) here = decl.name.text;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && GATES.has(node.expression.text)) {
      out.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, name: node.expression.text, args: node.arguments, fn: here });
    }
    ts.forEachChild(node, (child) => visit(child, here));
  };
  visit(sf, null);
  return out;
}

const CALLS = walk(SRC).flatMap(gateCalls);

/**
 * The actions that take a write gate: §2.3's list, plus the venue and CPD
 * certificate actions and the three DOI checks, which write the status
 * Crossref reports. Pinned so none of them can quietly take a read gate.
 */
const MOVED_TO_WRITE: Record<string, string[]> = {
  "services/campaigns-drafts.ts": ["uploadCampaignImage", "saveDraft"],
  "services/campaigns-templates.ts": ["saveCampaignTemplate", "deleteCampaignTemplate"],
  "services/campaigns-schedule.ts": ["scheduleCampaign", "deleteCampaign", "unscheduleCampaign"],
  "services/campaigns-send.ts": ["sendCampaign", "pauseCampaign", "resumeCampaign", "cancelCampaign", "startCampaignNow"],
  "services/campaigns-preview.ts": ["sendTestCampaign"],
  "services/doi.ts": [
    "assignDoi",
    "submitDoi",
    "checkDoiStatus",
    "markImportedDoisStale",
    "redepositAllStale",
    "assignIssueOwnDoi",
    "submitIssueOwnDoi",
    "checkIssueOwnDoi",
  ],
  "services/journal.ts": ["updateArticle", "createArticle", "createIssue", "updateIssue", "deleteIssue", "deleteArticles", "createAuthor"],
  "services/galleys.ts": ["uploadGalley", "deleteGalley"],
  // Only the staff decisions (recheck, deferred) take the section gate.
  "services/archive-checker.ts": ["submitReview"],
  // The route's own gate, above the multipart read.
  "pages/api/campaigns/images.ts": ["POST"],
};

const levelOf = (arg: ts.Expression | undefined): string | null => (arg && ts.isStringLiteral(arg) ? arg.text : null);

describe("section gates name their level", () => {
  // A detector that finds nothing passes everything.
  it("finds the gates at all", () => {
    expect(CALLS.filter((c) => c.name === "assertSection").length, "the parser found almost no assertSection calls under src/; the detector has stopped detecting").toBeGreaterThan(150);
    expect(CALLS.filter((c) => c.name === "assertEventAccess").length).toBeGreaterThan(10);
  });

  it("every call passes a level", () => {
    const missing = CALLS.filter((c) => c.args.length < 3).map((c) => `${c.file}:${c.line} ${c.name}(…) in ${c.fn ?? "?"}`);
    expect(missing, `These gates pass no level. Say "read" or "write": an action that changes anything asserts "write".\n${missing.join("\n")}`).toEqual([]);
  });

  it("a level written out is read or write (read or edit for assertCan)", () => {
    const odd = CALLS.filter((c) => c.args[2] && ts.isStringLiteral(c.args[2]) && !LEVELS(c.name).includes(c.args[2].text)).map((c) => `${c.file}:${c.line}`);
    expect(odd).toEqual([]);
  });

  const moved = Object.entries(MOVED_TO_WRITE).flatMap(([file, fns]) => fns.map((fn) => [file, fn] as const));
  it(`pins the ${moved.length} actions that assert write, not the read default`, () => {
    expect(moved.length).toBe(32);
  });

  it.each(moved)("%s %s asserts write", (file, fn) => {
    const gates = CALLS.filter((c) => c.file === file && c.fn === fn && c.name === "assertSection");
    expect(gates.length, `${file} ${fn}: no assertSection found. Renamed or moved? Update MOVED_TO_WRITE.`).toBeGreaterThan(0);
    for (const g of gates) expect(levelOf(g.args[2]), `${file}:${g.line} ${fn} changes things, so its gate asserts "write"`).toBe("write");
  });
});
