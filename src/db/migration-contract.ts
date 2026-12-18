// What makes a migration "leave the PREVIOUS app version working", read off the
// SQL. Pure (no filesystem, no database): the unit test guards every migration
// with it, and scripts/ops/check-migration-ledger.ts runs it over the migrations
// a release is about to apply.
//
// A statement here is one that the previously deployed code can trip over. It
// must either be avoided (split across two releases) or carry an
// `-- EXPAND-CONTRACT: <reason>` line saying why the previous version survives.

export const stripComments = (sql: string) => sql.replace(/--.*$/gm, "");

/** One identifier, optionally schema-qualified and quoted: `"members"`, `public."members"`. */
const IDENT = String.raw`(?:"?\w+"?\.)?"?(\w+)"?`;

/** Old rule: statements that are destructive wherever they appear. */
const ALWAYS = /\b(drop\s+(column|table|type|constraint)|rename\s+(column|to)|set\s+not\s+null)\b/gi;

/** Drops the previous version can still be calling or reading through. */
const DROP_OBJECT = /\bdrop\s+(function|view|materialized\s+view|trigger|index)\b/gi;

const CREATE_TABLE = new RegExp(String.raw`\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?${IDENT}`, "gi");
const ALTER_TABLE = new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${IDENT}`, "i");
const CREATE_UNIQUE_INDEX = new RegExp(String.raw`\bcreate\s+unique\s+index\b[\s\S]*?\bon\s+(?:only\s+)?${IDENT}`, "i");

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** Tables this migration creates itself: the previous version never touches them. */
function createdTables(sql: string): Set<string> {
  return new Set([...sql.matchAll(CREATE_TABLE)].map((m) => m[1]!.toLowerCase()));
}

/** Statements that can break the previously-deployed version, as short labels. */
export function destructiveStatements(sql: string): string[] {
  const clean = stripComments(sql);
  const found = new Set<string>();
  for (const m of clean.match(ALWAYS) ?? []) found.add(norm(m));
  for (const m of clean.match(DROP_OBJECT) ?? []) found.add(norm(m));

  const created = createdTables(clean);
  for (const raw of clean.split(";")) {
    const stmt = norm(raw);
    if (!stmt) continue;
    const table = (ALTER_TABLE.exec(stmt)?.[1] ?? CREATE_UNIQUE_INDEX.exec(stmt)?.[1])?.toLowerCase();
    // A table born in this same migration has no previous-version code to break.
    if (table && created.has(table)) continue;

    // ADD COLUMN ... NOT NULL with no DEFAULT: the old code's INSERTs fail.
    for (const col of stmt.split(/\badd\s+column\b/).slice(1)) {
      const def = col.split(/,\s*(?=add\b|alter\b|drop\b)/)[0]!;
      if (/\bnot\s+null\b/.test(def) && !/\bdefault\b|\bgenerated\b/.test(def)) found.add("add column not null without default");
    }
    if (/\balter\s+column\b[^,]*?\b(set\s+data\s+)?type\b/.test(stmt)) found.add("alter column type");
    if (/\balter\s+column\b[^,]*?\bdrop\s+default\b/.test(stmt)) found.add("drop default");
    if (/\badd\s+constraint\b/.test(stmt)) found.add("add constraint");
    if (/^create\s+unique\s+index\b/.test(stmt)) found.add("create unique index");
    if (/^alter\s+type\b.*\brename\s+value\b/.test(stmt)) found.add("alter type rename value");
  }
  return [...found];
}

/** The marker that makes a destructive migration deliberate rather than
 *  accidental. It must be followed by an actual reason ON THE SAME LINE.
 *
 *  🛑 `[ \t]`, never `\s`. `\s` matches a NEWLINE, so `\s*\S+` walks past the
 *  end of an empty marker and matches the first word of the SQL underneath. */
export const MARKER = /--[ \t]*EXPAND-CONTRACT:[ \t]*\S+/;

/** A deliberate contract step: destructive, and says why the previous version survives. */
export const isMarkedContract = (sql: string) => MARKER.test(sql) && destructiveStatements(sql).length > 0;

/** The tables, views and functions a contract migration reaches into. */
function contractTargets(sql: string): Set<string> {
  const clean = stripComments(sql);
  const out = new Set<string>();
  for (const raw of clean.split(";")) {
    const stmt = norm(raw);
    const t = ALTER_TABLE.exec(stmt)?.[1] ?? /\bdrop\s+table\s+(?:if\s+exists\s+)?(?:"?\w+"?\.)?"?(\w+)"?/.exec(stmt)?.[1];
    if (t) out.add(t.toLowerCase());
    const on = /\bon\s+(?:"?\w+"?\.)?"?(\w+)"?/.exec(stmt)?.[1];
    if (on && /^drop\s+(trigger|index)/.test(stmt)) out.add(on.toLowerCase());
    const obj = /^drop\s+(?:materialized\s+)?(?:view|function)\s+(?:if\s+exists\s+)?(?:"?\w+"?\.)?"?(\w+)"?/.exec(stmt)?.[1];
    if (obj) out.add(obj.toLowerCase());
  }
  return out;
}

const mentions = (sql: string, name: string) => new RegExp(String.raw`(^|[^\w])"?${name}"?([^\w]|$)`, "i").test(stripComments(sql));

export interface PendingMigration {
  tag: string;
  sql: string;
}

export interface BundledContract {
  contract: string;
  expand: string;
  target: string;
}

/**
 * The per-RELEASE hole in the per-migration rule. The box's previous image is
 * per release, and a release bundles every merge since the last: an expand
 * (merge A) and the contract that follows it (merge B) can ship together, and
 * the image rolled back to, which predates A, breaks. A marked contract is only
 * safe when an EARLIER release already carried what it relies on, so a release
 * is refused when its pending migrations hold a marked contract and an earlier
 * migration that touches the same table, view or function (other than creating
 * it: the previous version never saw a table made in this release).
 *
 * `pending` is in journal order.
 */
export function bundledContracts(pending: readonly PendingMigration[]): BundledContract[] {
  const out: BundledContract[] = [];
  pending.forEach((c, i) => {
    if (!isMarkedContract(c.sql)) return;
    for (const target of contractTargets(c.sql)) {
      for (const e of pending.slice(0, i)) {
        if (createdTables(stripComments(e.sql)).has(target)) continue;
        if (mentions(e.sql, target)) out.push({ contract: c.tag, expand: e.tag, target });
      }
    }
  });
  return out;
}
