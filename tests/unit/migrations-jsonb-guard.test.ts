import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { HISTORY, MIGRATION_FOLDERS } from "./_migration-folders";

/**
 * 🛑 `jsonb_set` RETURNS NULL IF ANY ARGUMENT IS NULL, and a content migration
 * is the place that bites.
 *
 * Take a statement such as
 *
 *     jsonb_set(draft, '{body}', to_jsonb(replace(draft->>'body', …)))
 *
 * run unguarded on a row whose `draft` has no `body` key: `draft->>'body'` is
 * NULL, `replace(NULL, …)` is NULL, `jsonb_set(…, NULL)` is NULL, and NULL
 * into a NOT NULL column fails the whole atomic batch and the release with it.
 * Dev-shaped rows all have a body, so nothing local says a word.
 *
 * src/db/migrations/CLAUDE.md states the rule and this test enforces it, so the
 * next unguarded one is a red test, not a red release.
 *
 * The rule: a migration that calls `jsonb_set(col, '{key}', …)` and BUILDS THE
 * NEW VALUE OUT OF THAT KEY must also promise the key is there. Four forms
 * count:
 *
 *   `? 'key'`        the jsonb key-exists operator, in a WHERE.
 *   `->>'key' =`     a WHERE comparing that key to something. This is an
 *                    existence test whether or not it was written as one: on a
 *                    row without the key `->>` is NULL, `NULL = 'x'` is NULL,
 *                    and the row is not matched. It protects the FIRST argument
 *                    too — a null `col` gives a null `->>` and drops out the
 *                    same way.
 *   `coalesce(`      a default for the argument that could be null — either
 *                    wrapping the target, `jsonb_set(coalesce(draft, '{}'), …)`,
 *                    or wrapping the read, `coalesce(draft->>'body', '')`.
 *   the value never  `jsonb_set(draft, '{blocks}', '[]'::jsonb)` cannot be
 *   reads the key    nulled by a missing `blocks`: jsonb_set CREATES the path,
 *                    and a literal third argument is not null. 0051 is the same
 *                    shape (`'"Active"'`). The unsafe statement above is
 *                    precisely the opposite — its third argument is
 *                    `replace(draft->>'body', …)`, a READ of the key it writes.
 *
 * Rejecting a correct migration would mean an allowlist, and an allowlist
 * entry for a migration that is genuinely correct is a rule admitting it is
 * wrong. So the rule describes what actually makes jsonb_set safe. (It does
 * not speak to a null TARGET — `published` is nullable and `jsonb_set(NULL, …)`
 * is NULL. That is the WHERE's job and the schema's, not this guard's.)
 *
 * ── HOW IT READS THE SQL ─────────────────────────────────────────────────────
 *
 * 🛑 CALL BY CALL, NOT BY REGEX. A regex such as
 * `/jsonb_set\s*\([^,]+,\s*'\{([a-z_]+)\}'/g` cannot cross a comma, so on a
 * NESTED call it matches the INNER `jsonb_set` and skips the outer key
 * entirely. `20260829T193146_hermeneutic_circular_back_issues.sql` writes
 * `{blocks}` AND `{body}`, and such a regex reports `blocks` twice and never
 * looks at `body`. So each `jsonb_set(` is found on its own and its arguments
 * split on the balanced top-level commas, quoting and nesting respected.
 *
 * 🛑 AND THE COALESCE HAS TO BE THE ONE IN THIS CALL. A `coalesce` anywhere
 * else in the file, in an unrelated INSERT or a different statement's WHERE,
 * vouches for nothing. It counts only as the call's own target, or its own
 * read of its own key.
 *
 * The other two forms stay per FILE, deliberately. Splitting SQL into statements
 * means parsing it — these files carry semicolons inside string literals (the
 * UKCP page body has one), so a naive split on `;` would be a guard that lies
 * about what it read. A file-level check can therefore be satisfied dishonestly
 * by a guard on a different statement. It is still worth having: it costs
 * nothing in a migration that is already correct, and it fails the unsafe
 * shape above.
 */


/** SQL comments stripped, so a file DISCUSSING the trap doesn't read as one
 *  falling into it — this suite's own migrations quote the failure at length. */
const withoutComments = (sql: string): string => sql.replace(/--[^\n]*/g, "");

/** One `jsonb_set(target, '{key}', value …)`, split into its own arguments. */
type SetCall = { key: string; target: string; value: string };

/**
 * Split the argument list of a call whose `(` is at `openAt`.
 *
 * String literals are skipped rather than scanned, because these files are full
 * of HTML: a body with a `(` in it, or an apostrophe, would otherwise move the
 * paren depth and hand back arguments that are not arguments. `''` doubles
 * inside an ordinary literal; `E'…'` also takes backslash escapes, and these
 * migrations use `E'\n'` throughout.
 *
 * Returns null on an unbalanced call, which the caller treats as "this test
 * cannot read your SQL" — loudly — rather than as a pass.
 */
function splitArgs(sql: string, openAt: number): string[] | null {
  const args: string[] = [];
  let depth = 1;
  let start = openAt + 1;
  let i = start;
  while (i < sql.length && depth > 0) {
    const c = sql[i]!;
    if (c === "'") {
      const escapes = /[Ee]/.test(sql[i - 1] ?? "") && !/[A-Za-z0-9_]/.test(sql[i - 2] ?? " ");
      i += 1;
      while (i < sql.length) {
        if (escapes && sql[i] === "\\") i += 2;
        else if (sql[i] !== "'") i += 1;
        else if (sql[i + 1] === "'") i += 2;
        else {
          i += 1;
          break;
        }
      }
      continue;
    }
    if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) {
        args.push(sql.slice(start, i));
        return args;
      }
    } else if (c === "," && depth === 1) {
      args.push(sql.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  return null;
}

/** How many `jsonb_set(` a file contains, whatever shape they are in. */
const setCallCount = (sql: string): number => sql.match(/jsonb_set\s*\(/gi)?.length ?? 0;

/**
 * Every `jsonb_set` call in the file, each read as itself.
 *
 * A nested call is found twice — once as the outer and once on its own — which
 * is the point: `jsonb_set(jsonb_set(draft, '{blocks}', …), '{body}', …)` writes
 * two keys and both are checked.
 */
function setCalls(sql: string): SetCall[] {
  const out: SetCall[] = [];
  const re = /jsonb_set\s*\(/gi;
  for (let m = re.exec(sql); m; m = re.exec(sql)) {
    const args = splitArgs(sql, m.index + m[0].length - 1);
    if (!args || args.length < 3) continue;
    const key = /^\s*'\{([a-z_]+)\}'\s*$/i.exec(args[1]!)?.[1];
    if (!key) continue;
    out.push({ key, target: args[0]!, value: args[2]! });
  }
  return out;
}

/** Does `expr` read `key` out of the jsonb — `x->'key'` or `x->>'key'`? */
const readsKey = (expr: string, key: string): boolean => new RegExp(`->>?\\s*'${key}'`, "i").test(expr);

/**
 * Does anything promise this call cannot write NULL? The four forms above —
 * two read from the whole file, two from the call itself.
 */
function guardsKey(sql: string, call: SetCall): boolean {
  const { key, target, value } = call;
  return (
    // The value is not built from the key, so the key's absence cannot null it.
    !readsKey(value, key) ||
    new RegExp(`\\?\\s*'${key}'`).test(sql) || // ? 'key'
    new RegExp(`->>\\s*'${key}'\\s*(=|<>|!=|\\bin\\b|\\blike\\b)`, "i").test(sql) || // WHERE …->>'key' = …
    /^\s*coalesce\s*\(/i.test(target) || // jsonb_set(coalesce(draft, '{}'), …)
    new RegExp(`coalesce\\s*\\(\\s*[^()]*->>?\\s*'${key}'`, "i").test(value) // coalesce(draft->>'key', …)
  );
}

describe("jsonb_set in a migration", () => {
  // Every folder's migrations (./_migration-folders.ts). The baseline writes no
  // jsonb_set; a migration after it that does is held to the same rule.
  const files = MIGRATION_FOLDERS.flatMap(({ name: folder, dir }) =>
    readdirSync(dir)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => ({ name: `${folder}/${name}`, sql: withoutComments(readFileSync(join(dir, name), "utf8")) })),
  ).filter(({ sql }) => /jsonb_set\s*\(/i.test(sql));

  it.runIf(HISTORY)("is used by at least one migration of the applied history, or this suite is guarding nothing", () => {
    // The failure mode this file exists to prevent is a guard that quietly
    // matches nothing, which is what a regex does when the shape under it changes.
    expect(files.map((f) => f.name)).not.toEqual([]);
  });

  // 🛑 EVERY CALL READ, OR THE FILE FAILS. Asking only that the file yield at
  // least one key lets a file whose SECOND call is unreadable pass on the
  // strength of its first, as a nested call does. One key per `jsonb_set(` in
  // the file, or say so.
  it.each(files)("$name is written in a shape this test can read", ({ name: file, sql }) => {
    expect(
      setCalls(sql).length,
      `${file} calls jsonb_set in a shape this test cannot read — a path that is not a '{key}' literal, ` +
        `or an unbalanced call. Widen the pattern rather than leaving the call unchecked.`,
    ).toBe(setCallCount(sql));
  });

  it.each(files)("$name guards every key path it writes", ({ name: file, sql }) => {
    const calls = setCalls(sql);
    expect(calls, `${file} matched the jsonb_set filter but yielded no readable call`).not.toEqual([]);

    for (const call of calls) {
      expect(
        guardsKey(sql, call),
        `${file} writes jsonb_set(…, '{${call.key}}', …) from a value that READS '${call.key}', and nothing ` +
          `promises the key is there. jsonb_set returns NULL when any argument is NULL, so on a row without ` +
          `it this writes NULL — which failed release 32784879885 and rolled the beta back. Guard it with ` +
          `\`? '${call.key}'\`, a WHERE on \`->>'${call.key}'\`, or a coalesce around the read. ` +
          `See src/db/migrations/CLAUDE.md.`,
      ).toBe(true);
    }
  });

  // 🛑 GUARDS THE GUARD. The rule is wide enough to accept the correct forms
  // above, and a wide rule is one edit away from accepting everything. So it is
  // held against real unsafe SQL: RELEASE_BREAKER is verbatim from the
  // unguarded version of _drop_advertising_prices_aside.
  //
  // The trap is specific: that statement DOES contain `draft->>'body'`, inside
  // `replace(…)`. It is a read of the key, not a test that it exists, and the
  // comparison form above must not mistake one for the other.
  /** Every unguarded key in a snippet, as the file-level check would report it. */
  const unguarded = (sql: string): string[] =>
    setCalls(withoutComments(sql))
      .filter((c) => !guardsKey(withoutComments(sql), c))
      .map((c) => c.key);

  const RELEASE_BREAKER = `update site_pages
      set draft = jsonb_set(draft, '{body}', to_jsonb(replace(draft->>'body', '<aside>x</aside>', '')))
      where slug = 'about/publications/advertising';`;

  it("rejects an unguarded jsonb_set of a page's body", () => {
    expect(setCalls(RELEASE_BREAKER).map((c) => c.key)).toEqual(["body"]);
    expect(unguarded(RELEASE_BREAKER)).toEqual(["body"]);
  });

  // 🛑 CONTROL FOR THE NESTED CALL. One more `jsonb_set` around the statement
  // above, and a single-regex extraction sees only `blocks`, a key that is
  // genuinely safe, and never `body`. This keeps the call-by-call reading from
  // going back to one regex.
  it("rejects the same statement wrapped one level deep", () => {
    const nested = `update site_pages
      set draft = jsonb_set(jsonb_set(draft, '{blocks}', '[]'::jsonb), '{body}', to_jsonb(replace(draft->>'body', '<aside>x</aside>', '')))
      where slug = 'about/publications/advertising';`;
    expect(setCalls(nested).map((c) => c.key)).toEqual(["body", "blocks"]);
    expect(unguarded(nested)).toEqual(["body"]);
  });

  // 🛑 CONTROL FOR THE FILE-WIDE COALESCE. A `coalesce` in a statement that has
  // nothing to do with the jsonb_set must not vouch for it, or any migration
  // that happened to contain one anywhere would be exempt from the whole rule.
  it("is not satisfied by a coalesce in an unrelated statement", () => {
    const elsewhere = `insert into site_settings (key, value) values (coalesce(null, 'x'), 'y');
      ${RELEASE_BREAKER}`;
    expect(unguarded(elsewhere)).toEqual(["body"]);
  });

  it("accepts each of the four forms, so the rule is not passing by accident", () => {
    expect(unguarded(`update t set draft = jsonb_set(draft, '{body}', to_jsonb(draft->>'body')) where draft ? 'body'`)).toEqual([]);
    expect(unguarded(`update t set f = jsonb_set(f, '{status}', to_jsonb(f->>'status')) where f->>'status' = 'Renewing soon'`)).toEqual([]);
    expect(unguarded(`update t set draft = jsonb_set(coalesce(draft, '{}'::jsonb), '{body}', to_jsonb(draft->>'body'))`)).toEqual([]);
    expect(unguarded(`update t set draft = jsonb_set(draft, '{body}', to_jsonb(coalesce(draft->>'body', '')))`)).toEqual([]);
    // The fourth: the value is not built from the key, so its absence is nothing
    // to promise about. jsonb_set creates the path.
    expect(unguarded(`update t set draft = jsonb_set(draft, '{blocks}', '[]'::jsonb)`)).toEqual([]);
    // …and a key guarded is not every key guarded.
    expect(unguarded(`update t set draft = jsonb_set(draft, '{lead}', to_jsonb(draft->>'lead')) where draft ? 'body'`)).toEqual(["lead"]);
    // …nor is a coalesce over something OTHER than the read.
    expect(unguarded(`update t set draft = jsonb_set(draft, '{body}', to_jsonb(replace(draft->>'body', coalesce(x, 'a'), 'b')))`)).toEqual(["body"]);
  });

  // The argument splitter has to survive the content these migrations actually
  // carry: HTML with brackets and apostrophes in it, and `E'\n'` between the
  // concatenated lines. A literal scanned as code moves the paren depth and
  // hands back arguments that are not arguments.
  it("reads a call whose literals contain brackets, quotes and escapes", () => {
    const call = setCalls(`jsonb_set(draft, '{body}', to_jsonb('<p>a (b) ''c''</p>' || E'\\n' || '<p>d, e</p>'))`);
    expect(call.map((c) => c.key)).toEqual(["body"]);
    expect(call[0]!.target.trim()).toBe("draft");
  });
});
