// What makes a migration "leave the PREVIOUS app version working", read off the
// SQL. Pure (no filesystem, no database): the unit test guards every migration
// with it.
//
// A statement found here is one the previously deployed code can trip over. A
// migration holding one must either avoid it (split across two releases) or
// carry an `-- EXPAND-CONTRACT: <reason>` line saying why the previous version
// survives. Whether a release bundles a contract with the code change it relies
// on is not checked here: that is the author's to keep apart, one release each.

/** Both comment forms out, a block comment leaving a space so `SET/**\/NOT` stays two words. */
export const stripComments = (sql: string) => sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--.*$/gm, "");

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** One name, quoted or not. */
const PART = String.raw`(?:"[^"]+"|\w+)`;
/** A possibly schema-qualified name; captures the schema (optional) and the name. */
const NAME = String.raw`(?:(${PART})\.)?(${PART})`;
const unquote = (s: string) => s.replace(/"/g, "").toLowerCase();
const qualified = (schema: string | undefined, name: string) => `${schema ? unquote(schema) : "public"}.${unquote(name)}`;

/** Removals and renames, wherever they appear in a statement (a DO block included). */
const ALWAYS = /\b(drop\s+(?:column|table|type|constraint|index|sequence|schema|policy|identity)|rename\s+(?:column|constraint|value))\b/g;

/** Objects a migration often drops only to create again at once. */
const OBJECT = String.raw`(trigger|function|view|materialized\s+view)`;
const DROP_OBJECT = new RegExp(String.raw`\bdrop\s+${OBJECT}\s+(?:if\s+exists\s+)?${NAME}`, "g");
const CREATE_OBJECT = new RegExp(String.raw`\bcreate\s+(?:or\s+replace\s+)?(?:constraint\s+)?${OBJECT}\s+${NAME}`, "g");

const CREATE_TABLE = new RegExp(String.raw`\bcreate\s+(?:unlogged\s+)?table\s+(?!if\s+not\s+exists\b)${NAME}`, "g");
const ALTER_TABLE = new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${NAME}\s+([\s\S]*)$`);
const CREATE_UNIQUE_INDEX = new RegExp(String.raw`\bcreate\s+unique\s+index\b.*?\bon\s+(?:only\s+)?${NAME}`);
const ALTER_COLUMN = new RegExp(String.raw`^alter\s+(?:column\s+)?${PART}\s+(.*)$`);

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

/** Statements that can break the previously-deployed version, as short labels. */
export function destructiveStatements(sql: string): string[] {
  const clean = norm(stripComments(sql));
  const fragments = clean.split(";").map((s) => s.trim()).filter(Boolean);
  const found = new Set<string>();

  // Tables this migration creates itself, as `schema.table`: the previous version
  // never touches them. Not `CREATE TABLE IF NOT EXISTS`: that table may already
  // exist, with old code using it.
  const created = new Set([...clean.matchAll(CREATE_TABLE)].map((m) => qualified(m[1], m[2]!)));
  const recreated = new Set([...clean.matchAll(CREATE_OBJECT)].map((m) => `${norm(m[1]!)} ${qualified(m[2], m[3]!)}`));

  for (const f of fragments) {
    for (const m of f.match(ALWAYS) ?? []) found.add(m);
    // Dropped only to be created again in the same migration: the object stays.
    for (const m of f.matchAll(DROP_OBJECT)) {
      if (!recreated.has(`${norm(m[1]!)} ${qualified(m[2], m[3]!)}`)) found.add(`drop ${norm(m[1]!)}`);
    }
    // Renaming an index breaks no query.
    if (/\brename\s+to\b/.test(f) && !/\balter\s+index\b/.test(f)) found.add("rename to");

    const alter = ALTER_TABLE.exec(f);
    // A table born in this same migration has no previous-version code to break.
    const fresh = !!alter && created.has(qualified(alter[1], alter[2]!));
    const narrow = (label: string) => {
      if (!fresh) found.add(label);
    };
    if (/\bset\s+not\s+null\b/.test(f)) narrow("set not null");

    if (alter) {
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
