// What makes a migration "leave the PREVIOUS app version working", read off the
// SQL. Pure (no filesystem, no database, no git): the unit test guards every
// migration with it, and scripts/ops/check-migration-ledger.ts --release runs it
// over the migrations a release is about to apply.
//
// A statement found here is one the previously deployed code can trip over. A
// migration holding one carries a marker line:
//
//   -- EXPAND-CONTRACT: <reason>
//       The previous version survives it as it stands, and the reason says why
//       (a unique index on a column added unused, a type change nothing reads).
//       Enough for the narrowing kinds, never for a CONTRACT_KINDS statement.
//
//   -- EXPAND-CONTRACT: relies-on <commit> <reason>
//       A contract: it removes something old code used, so it is safe only once
//       the code serving when it runs has stopped using it. <commit> is the
//       commit of this repo that stopped. A release refuses it unless that commit
//       is in the image the box is serving (releaseRefusals, below), because that
//       image is the one a rollback returns to.

export const stripComments = (sql: string) => sql.replace(/--.*$/gm, "");

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** One name, quoted or not. */
const PART = String.raw`(?:"[^"]+"|\w+)`;
/** A possibly schema-qualified name; captures the schema (optional) and the name. */
const NAME = String.raw`(?:(${PART})\.)?(${PART})`;
const unquote = (s: string) => s.replace(/"/g, "").toLowerCase();
const tableKey = (schema: string | undefined, name: string) => `${schema ? unquote(schema) : "public"}.${unquote(name)}`;

/**
 * Removing or renaming something the previous version uses: a rollback to it
 * fails until the code serving has stopped using it. Needs `relies-on`.
 */
export const CONTRACT_KINDS: ReadonlySet<string> = new Set([
  "drop column",
  "drop table",
  "drop type",
  "drop function",
  "drop view",
  "drop materialized view",
  "drop trigger",
  "drop sequence",
  "drop schema",
  "drop policy",
  "drop default",
  "drop identity",
  "rename column",
  "rename to",
  "rename constraint",
  "rename value",
  "set not null",
]);

/** Wherever they appear (a DO block included), and never exempt. */
const ALWAYS =
  /\b(drop\s+(?:column|table|type|constraint|function|view|materialized\s+view|trigger|index|sequence|schema|policy|identity)|rename\s+(?:column|to|constraint|value)|set\s+not\s+null)\b/gi;

const CREATE_TABLE = new RegExp(String.raw`^create\s+(?:unlogged\s+)?table\s+(?!if\s+not\s+exists\b)${NAME}`);
const ALTER_TABLE = new RegExp(String.raw`^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${NAME}\s+([\s\S]*)$`);
const CREATE_UNIQUE_INDEX = new RegExp(String.raw`^create\s+unique\s+index\b.*?\bon\s+(?:only\s+)?${NAME}`);
const ALTER_COLUMN = new RegExp(String.raw`^alter\s+(?:column\s+)?${PART}\s+(.*)$`);

const statements = (sql: string) => stripComments(sql).split(";").map(norm).filter(Boolean);

/** Splits `a, b (c, d), e` at the commas outside brackets. */
function topLevelParts(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      out.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(s.slice(start).trim());
  return out.filter(Boolean);
}

/**
 * Tables this migration creates itself, as `schema.table`: the previous version
 * never touches them. `CREATE TABLE IF NOT EXISTS` is not one: the table may
 * already exist, with old code using it.
 */
function createdTables(sql: string): Set<string> {
  const out = new Set<string>();
  for (const stmt of statements(sql)) {
    const m = CREATE_TABLE.exec(stmt);
    if (m) out.add(tableKey(m[1], m[2]!));
  }
  return out;
}

/** Statements that can break the previously-deployed version, as short labels. */
export function destructiveStatements(sql: string): string[] {
  const found = new Set<string>();
  for (const m of stripComments(sql).match(ALWAYS) ?? []) found.add(norm(m));

  const created = createdTables(sql);
  for (const stmt of statements(sql)) {
    const alter = ALTER_TABLE.exec(stmt);
    if (alter) {
      // A table born in this same migration has no previous-version code to
      // break, so the narrowing kinds pass on it. The ALWAYS net above does not.
      const fresh = created.has(tableKey(alter[1], alter[2]!));
      const narrow = (label: string) => {
        if (!fresh) found.add(label);
      };
      for (const action of topLevelParts(alter[3]!)) {
        // COLUMN is optional in Postgres: `DROP "x"`, `RENAME "a" TO "b"`, `ALTER "x" TYPE`, `ADD "x" text`.
        if (/^drop\s+(?!constraint\b|column\b)/.test(action)) found.add("drop column");
        if (/^rename\s+(?!to\b|column\b|constraint\b)/.test(action)) found.add("rename column");
        const column = ALTER_COLUMN.exec(action);
        if (column && !/^alter\s+constraint\b/.test(action)) {
          const rest = column[1]!;
          if (/^(?:set\s+data\s+)?type\b/.test(rest)) narrow("alter column type");
          if (/^drop\s+default\b/.test(rest)) narrow("drop default");
        }
        const add = /^add\s+(.*)$/.exec(action);
        if (add) {
          const rest = add[1]!;
          // CONSTRAINT is optional too: `ADD UNIQUE (...)`, `ADD CHECK (...)`, `ADD PRIMARY KEY`.
          if (/^(?:constraint|unique|check|primary\s+key|foreign\s+key|exclude)\b/.test(rest)) narrow("add constraint");
          else {
            // ADD [COLUMN] ... NOT NULL with no DEFAULT: the old code's INSERTs fail.
            const def = rest.replace(/^column\s+/, "");
            if (/\bnot\s+null\b/.test(def) && !/\b(?:default|generated)\b/.test(def)) narrow("add column not null without default");
          }
        }
      }
      continue;
    }
    const unique = CREATE_UNIQUE_INDEX.exec(stmt);
    if (unique && !created.has(tableKey(unique[1], unique[2]!))) found.add("create unique index");
  }
  return [...found];
}

/** Any reasoned marker. It must be followed by a reason ON THE SAME LINE.
 *
 *  🛑 `[ \t]`, never `\s`. `\s` matches a NEWLINE, so `\s*\S+` walks past the
 *  end of an empty marker and matches the first word of the SQL underneath. */
export const MARKER = /--[ \t]*EXPAND-CONTRACT:[ \t]*\S+/;

/** The contract marker: the commit, then a reason, on one line. */
const RELIES_ON = /--[ \t]*EXPAND-CONTRACT:[ \t]*relies-on[ \t]+([0-9a-f]{7,40})[ \t]+\S/g;

/** The commits a migration's contract markers name. */
export const reliesOn = (sql: string) => [...sql.matchAll(RELIES_ON)].map((m) => m[1]!);

/** What the per-migration rule says about one file, or null when it is fine. */
export function markerProblem(sql: string): string | null {
  const hits = destructiveStatements(sql);
  if (hits.length === 0) return null;
  if (!MARKER.test(sql)) return `unmarked: ${hits.join(", ")}`;
  const contracts = hits.filter((h) => CONTRACT_KINDS.has(h));
  if (contracts.length > 0 && reliesOn(sql).length === 0) return `a contract with no relies-on commit: ${contracts.join(", ")}`;
  return null;
}

export interface PendingMigration {
  tag: string;
  sql: string;
}

/** What the box is serving now: the image a rollback returns to. */
export type Served = { kind: "none" } | { kind: "unknown"; why: string } | { kind: "commits"; commits: readonly string[] };

/**
 * Read from the text deploy/deploy-steps.sh writes: `none` (nothing serving, so
 * nothing to roll back to), `unknown: <why>`, or one 40-character commit per
 * line, every commit in the history of the serving image's code.
 */
export function parseServed(text: string): Served {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { kind: "unknown", why: "no list of the serving image's commits was given" };
  if (lines[0] === "none") return { kind: "none" };
  if (lines[0]!.startsWith("unknown")) return { kind: "unknown", why: lines[0]!.replace(/^unknown:?\s*/, "") || "not said" };
  const bad = lines.find((l) => !/^[0-9a-f]{40}$/.test(l));
  if (bad) return { kind: "unknown", why: `the commit list holds a line that is not a commit: ${bad.slice(0, 60)}` };
  return { kind: "commits", commits: lines };
}

export interface Refusal {
  tag: string;
  reason: string;
}

/**
 * The per-RELEASE half of the rule. The image a rollback returns to is the one
 * serving now, and a release bundles every merge since it: a "stop reading X"
 * change and the migration dropping X can ship together, and that image still
 * reads X. So a pending contract is refused unless every commit it relies on is
 * already in the serving image. Additive and narrowing migrations pass.
 * `override` holds migration tags an operator has let through by name.
 */
export function releaseRefusals(pending: readonly PendingMigration[], served: Served, override: ReadonlySet<string> = new Set()): Refusal[] {
  const out: Refusal[] = [];
  for (const m of pending) {
    if (override.has(m.tag)) continue;
    const contracts = destructiveStatements(m.sql).filter((h) => CONTRACT_KINDS.has(h));
    const commits = reliesOn(m.sql);
    if (contracts.length > 0 && commits.length === 0) {
      out.push({ tag: m.tag, reason: `it holds ${contracts.join(", ")} and names no relies-on commit` });
      continue;
    }
    if (commits.length === 0 || served.kind === "none") continue;
    if (served.kind === "unknown") {
      out.push({ tag: m.tag, reason: `it relies on ${commits.join(", ")}, and what the box serves cannot be told: ${served.why}` });
      continue;
    }
    for (const c of commits) {
      if (!served.commits.some((s) => s.startsWith(c))) {
        out.push({ tag: m.tag, reason: `it relies on commit ${c}, which the image the box serves does not contain` });
      }
    }
  }
  return out;
}
