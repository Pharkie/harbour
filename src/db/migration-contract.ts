// What makes a migration "leave the PREVIOUS app version working", read off the
// SQL. Pure (no filesystem, no database): the unit test guards every migration
// with it.
//
// A statement found here is one the previously deployed code can trip over. A
// migration holding one must either avoid it (split across two releases) or
// carry an `-- EXPAND-CONTRACT: <reason>` line saying why the previous version
// survives. It reads SQL to catch honest mistakes; it is not a proof. Whether a
// release bundles a contract with the code change it relies on is not checked
// here: that is the author's to keep apart, one release each.

/**
 * The SQL with comments removed and the text of string literals blanked, so
 * neither a `--` inside a string nor a statement inside a comment misleads what
 * follows. A block comment leaves a space, so `SET/**\/NOT` stays two words.
 * Quoted identifiers and dollar-quoted bodies (a DO block's SQL) are kept.
 */
export function readableSql(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    if (two === "--") {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end;
    } else if (two === "/*") {
      const end = sql.indexOf("*/", i + 2);
      out += " ";
      i = end < 0 ? sql.length : end + 2;
    } else if (sql[i] === "'") {
      // '' inside a literal is a quote, not its end.
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      out += "''";
      i = j + 1;
    } else if (sql[i] === '"') {
      const end = sql.indexOf('"', i + 1);
      const stop = end < 0 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
    } else {
      out += sql[i];
      i++;
    }
  }
  return out;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** One name, quoted or not. */
const PART = String.raw`(?:"[^"]+"|\w+)`;
/** A possibly schema-qualified name; captures the schema (optional) and the name. */
const NAME = String.raw`(?:(${PART})\.)?(${PART})`;
const unquote = (s: string) => s.replace(/"/g, "").toLowerCase();
const qualified = (schema: string | undefined, name: string) => `${schema ? unquote(schema) : "public"}.${unquote(name)}`;
const args = (s: string | undefined) => (s ?? "").replace(/[\s"]/g, "");

/** Removals, renames and narrowed access, wherever they appear in a statement (a DO block included). */
const ALWAYS =
  /\b(drop\s+(?:column|table|type|constraint|index|sequence|schema|policy|identity|extension|domain|procedure|rule)|rename\s+(?:column|constraint|value)|enable\s+row\s+level\s+security|revoke)\b/g;

/** SQL built at run time cannot be read, so it always needs a reason. */
const DYNAMIC = /\bexecute\b(?!\s+(?:function|procedure)\b)|\bformat\s*\(/;

const CREATE_TABLE = new RegExp(String.raw`\bcreate\s+(?:unlogged\s+)?table\s+(?!if\s+not\s+exists\b)${NAME}`, "g");
const ALTER_TABLE_HEAD = new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${NAME}\s+`, "g");
const CREATE_UNIQUE_INDEX = new RegExp(String.raw`\bcreate\s+unique\s+index\b.*?\bon\s+(?:only\s+)?${NAME}`);
const ALTER_COLUMN = new RegExp(String.raw`^alter\s+(?:column\s+)?${PART}\s+(.*)$`);

/** Views, functions and triggers, keyed so only an EXACT re-creation matches a drop. */
const DROP_LIST = /\bdrop\s+(view|materialized\s+view|function)\s+(?:if\s+exists\s+)?(.*)$/;
const LIST_ITEM = new RegExp(String.raw`^${NAME}(?=\s|\(|$)`);
const DROP_TRIGGER = /\bdrop\s+trigger\b(.*)$/;
const TRIGGER_ITEM = new RegExp(String.raw`^\s+(?:if\s+exists\s+)?(${PART})\s+on\s+${NAME}(?:\s+restrict)?$`);
const CREATE_VIEW = new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?(view|materialized\s+view)\s+(?:if\s+not\s+exists\s+)?${NAME}(?!\s*\.)(?=\s|\(|$)`, "g");
const CREATE_FUNCTION = new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?function\s+${NAME}\s*\(`, "g");
const CREATE_TRIGGER = new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s+(${PART})\s+(?:before|after|instead\s+of)\s+(?:"[^"]+"|[^"])*?\bon\s+`, "g");
const TRIGGER_TABLE = new RegExp(String.raw`^${NAME}(?!\s*\.)(?=\s|$)`);

/** The closing parenthesis of an argument list, including any nested type modifiers. */
function argumentListEnd(s: string): number {
  if (s[0] !== "(") return -1;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') quoted = !quoted;
    if (quoted) continue;
    if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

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

/** One `ALTER TABLE`'s actions: what follows its name, up to the next ALTER TABLE in the fragment. */
function alterTables(f: string): { table: string; actions: string[] }[] {
  const heads = [...f.matchAll(ALTER_TABLE_HEAD)];
  return heads.map((m, n) => ({
    table: qualified(m[1], m[2]!),
    actions: topLevelParts(f.slice(m.index! + m[0].length, heads[n + 1]?.index ?? f.length)),
  }));
}

/** Statements that can break the previously-deployed version, as short labels. */
export function destructiveStatements(sql: string): string[] {
  const clean = norm(readableSql(sql));
  const fragments = clean.split(";").map((s) => s.trim()).filter(Boolean);
  const found = new Set<string>();
  if (DYNAMIC.test(clean)) found.add("dynamic sql");

  // Tables this migration creates itself, as `schema.table`: the previous version
  // never touches them. Not `CREATE TABLE IF NOT EXISTS`: that table may already
  // exist, with old code using it.
  const created = new Set([...clean.matchAll(CREATE_TABLE)].map((m) => qualified(m[1], m[2]!)));

  // Each drop of a view, function or trigger, and each creation, with the
  // fragment it is in: a drop is no drop when the same object, signature and
  // table included, is created again AFTER it without cascading to dependents.
  const drops: { key: string; label: string; at: number }[] = [];
  const creates: { key: string; at: number }[] = [];
  fragments.forEach((f, at) => {
    const list = DROP_LIST.exec(f);
    if (list) {
      const kind = norm(list[1]!);
      if (/\s+cascade$/.test(list[2]!)) found.add(`drop ${kind}`);
      const items = list[2]!.replace(/\s+(?:cascade|restrict)$/, "");
      for (const item of topLevelParts(items)) {
        const m = LIST_ITEM.exec(item);
        const tail = m ? item.slice(m[0].length).trim() : "";
        if (!m || (tail && argumentListEnd(tail) !== tail.length - 1)) {
          // An unidentified object cannot be proved to have been re-created.
          found.add(`drop ${kind}`);
          break;
        }
        const sig = kind === "function" ? `(${args(tail.slice(1, -1))})` : "";
        drops.push({ key: `${kind} ${qualified(m[1], m[2]!)}${sig}`, label: `drop ${kind}`, at });
      }
    }
    const trigger = DROP_TRIGGER.exec(f);
    if (trigger) {
      const m = TRIGGER_ITEM.exec(trigger[1]!);
      if (m) drops.push({ key: `trigger ${unquote(m[1]!)} on ${qualified(m[2], m[3]!)}`, label: "drop trigger", at });
      // CASCADE or an unidentified object cannot be proved safe by re-creation.
      else found.add("drop trigger");
    }
    for (const m of f.matchAll(CREATE_VIEW)) creates.push({ key: `${norm(m[1]!)} ${qualified(m[2], m[3]!)}`, at });
    for (const m of f.matchAll(CREATE_FUNCTION)) {
      const tail = f.slice(m.index! + m[0].length - 1);
      const end = argumentListEnd(tail);
      if (end !== -1) creates.push({ key: `function ${qualified(m[1], m[2]!)}(${args(tail.slice(1, end))})`, at });
    }
    for (const m of f.matchAll(CREATE_TRIGGER)) {
      const table = TRIGGER_TABLE.exec(f.slice(m.index! + m[0].length));
      if (table) creates.push({ key: `trigger ${unquote(m[1]!)} on ${qualified(table[1], table[2]!)}`, at });
    }
  });
  for (const d of drops) if (!creates.some((c) => c.key === d.key && c.at > d.at)) found.add(d.label);

  for (const f of fragments) {
    for (const m of f.match(ALWAYS) ?? []) found.add(m);
    // Renaming an index breaks no query.
    if (/\brename\s+to\b/.test(f) && !/\balter\s+index\b/.test(f)) found.add("rename to");
    if (/\balter\b.*\bset\s+schema\b/.test(f)) found.add("set schema");

    const alters = alterTables(f);
    if (alters.length === 0 && /\bset\s+not\s+null\b/.test(f)) found.add("set not null");
    for (const { table, actions } of alters) {
      // A table born in this same migration has no previous-version code to break.
      const fresh = created.has(table);
      const narrow = (label: string) => {
        if (!fresh) found.add(label);
      };
      for (const action of actions) {
        if (/\bset\s+not\s+null\b/.test(action)) narrow("set not null");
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
    }
    const unique = CREATE_UNIQUE_INDEX.exec(f);
    if (unique && !created.has(qualified(unique[1], unique[2]!))) found.add("create unique index");
  }
  return [...found];
}

/** The marker that makes a destructive migration deliberate rather than
 *  accidental. It must be followed by an actual reason ON THE SAME LINE.
 *
 *  🛑 `[ \t]`, never `\s`. `\s` matches a NEWLINE, so `\s*\S+` walks past the
 *  end of an empty marker and matches the first word of the SQL underneath. */
export const MARKER = /--[ \t]*EXPAND-CONTRACT:[ \t]*\S+/;

/** What the rule says about one file, or null when it is fine. */
export function markerProblem(sql: string): string | null {
  const hits = destructiveStatements(sql);
  return hits.length > 0 && !MARKER.test(sql) ? hits.join(", ") : null;
}
