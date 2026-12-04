// The migration journal's stamping rule, and the re-stamp a branch needs after
// it merges main.
//
// Pure: no filesystem, no git, no clock. `scripts/dev/new-migration.ts` stamps a
// new entry with it; `scripts/dev/restamp-migrations.ts` (`bun run db:restamp`)
// reads git and the disk, hands both sides in here, and applies what comes back.
// Tested in `tests/unit/migration-restamp.test.ts`.
//
// ── WHY A BRANCH HAS TO RE-STAMP AT ALL ─────────────────────────────────────
// drizzle runs only journal entries whose `when` is above the highest
// `created_at` a database has applied (PgDialect.migrate; the long note is in
// `new-migration.ts`). `db:new` makes `when` monotonic in AUTHORING order, but a
// database is written in MERGE order: a branch that authored at 10:00 and lands
// after main's 11:00 entry has been deployed is skipped IN SILENCE, production
// included. So the branch that lands second moves
// its own entries above main's tail, and renames their files to match, because
// the tag is formatted out of `when` and the two must never disagree.
//
// ── WHAT IT MAY NEVER TOUCH ─────────────────────────────────────────────────
// An entry already on origin/main has run on production. Its `when`, tag and
// position are taken verbatim from main's journal and never recomputed
// (`tests/unit/migrations-immutability.test.ts` fails the gate otherwise).
//
// Nor one that belongs to ANOTHER branch. A branch stacked on an unmerged PR
// carries that PR's migrations too, and "absent from origin/main" would count
// them as its own and rename them under the other PR. So a branch's own are
// those absent from its BASE; the base's are kept
// verbatim for the base PR to re-stamp when it merges main, and the branch's
// own still land above everything.

export type JournalEntry = { idx: number; version: string; when: number; tag: string; breakpoints: boolean };
export type Journal = { version: string; dialect: string; entries: JournalEntry[] };

/**
 * The `when` for an entry going after `lastWhen`: `max(now, last + 1)`.
 *
 * Monotonic by construction. `+ 1` rather than `+ 1 hour`: nothing reads the
 * gap, only the ordering, and a clock that has drifted behind a colleague's
 * should still produce a runnable migration.
 */
export function nextWhen(lastWhen: number | undefined, now: number): number {
  return Math.max(now, (lastWhen ?? 0) + 1);
}

/** `when` as the tag's timestamp: YYYYMMDDTHHMMSS in UTC, the milliseconds dropped. */
export function stampOf(when: number): string {
  const d = new Date(when);
  const two = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}` +
    `T${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`
  );
}

/** The tag — and so the filename — for a migration called `name` stamped at `when`. */
export function tagFor(when: number, name: string): string {
  return `${stampOf(when)}_${name}`;
}

const TAG_PREFIX = /^(\d{4}|\d{8}T\d{6})_/;

/** A tag without its `NNNN_` or `YYYYMMDDTHHMMSS_` prefix: the name `db:new` was given. */
export function nameOf(tag: string): string {
  return tag.replace(TAG_PREFIX, "");
}

/** The instant a timestamped tag names, or null for the 0000–0133 sequence. */
export function tagMillis(tag: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})_/.exec(tag);
  if (!m) return null;
  return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
}

const CONFLICT_START = /^<{7}(?: |$)/m;

/** Whether a file still carries git's conflict markers. */
export function hasConflictMarkers(text: string): boolean {
  return CONFLICT_START.test(text);
}

/**
 * Both sides of a conflicted file, rebuilt: every line outside the markers plus
 * one side's hunks. A diff3 base section (`|||||||`) belongs to neither. Two
 * branches appending to the journal's tail conflict exactly there, and each
 * side rebuilt this way is the whole journal that side had — valid JSON.
 */
export function conflictSides(text: string): [ours: string, theirs: string] {
  const ours: string[] = [];
  const theirs: string[] = [];
  let state: "both" | "ours" | "base" | "theirs" = "both";
  for (const line of text.split("\n")) {
    if (/^<{7}(?: |$)/.test(line)) state = "ours";
    else if (state === "ours" && /^\|{7}(?: |$)/.test(line)) state = "base";
    else if ((state === "ours" || state === "base") && /^={7}$/.test(line)) state = "theirs";
    else if (state === "theirs" && /^>{7}(?: |$)/.test(line)) state = "both";
    else if (state === "both") {
      ours.push(line);
      theirs.push(line);
    } else if (state === "ours") ours.push(line);
    else if (state === "theirs") theirs.push(line);
  }
  return [ours.join("\n"), theirs.join("\n")];
}

/** Every journal a text holds: itself if it parses, both sides if it is conflicted, else none. */
function journalsIn(text: string): Journal[] {
  const candidates = hasConflictMarkers(text) ? conflictSides(text) : [text];
  const out: Journal[] = [];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Journal;
      if (Array.isArray(parsed?.entries)) out.push(parsed);
    } catch {
      // A side that does not parse offers nothing; another source may.
    }
  }
  return out;
}

/**
 * What is wrong with a journal's TEXT that `bun run db:restamp` fixes, or null.
 * The three shapes a merge of main leaves behind: conflict markers, a hand
 * resolution that no longer parses, and entries whose `when` goes backwards —
 * the lower one is skipped in silence on any database that applied the higher.
 */
export function journalFault(text: string): string | null {
  if (hasConflictMarkers(text)) return "still has merge-conflict markers";
  let journal: Journal;
  try {
    journal = JSON.parse(text) as Journal;
  } catch (err) {
    return `is not valid JSON (${(err as Error).message})`;
  }
  const entries = journal.entries ?? [];
  for (let i = 1; i < entries.length; i++) {
    const [a, b] = [entries[i - 1]!, entries[i]!];
    if (b.when <= a.when) return `goes backwards: ${b.tag} (when ${b.when}) comes after ${a.tag} (when ${a.when})`;
  }
  return null;
}

export type Rename = { from: string; to: string };

export type RestampPlan = {
  /** The journal to write: main's entries verbatim, then the branch's own. */
  journal: Journal;
  /** Migration files to move, old tag → new tag. Empty when every own entry already sat above main. */
  renames: Rename[];
  /** The branch's own entries, in the order they now run, with where each came from. */
  own: { from: string; entry: JournalEntry; before: number | null }[];
  /**
   * The base branch's entries that main lacks: another PR's, kept verbatim but
   * for `idx`, between main's and the branch's own. `belowMain` when one sits at
   * or below main's tail, which that PR's own re-stamp has to fix. Empty when
   * the base is main.
   */
  inherited: { entry: JournalEntry; belowMain: boolean }[];
  /** Entries on origin/main or the base with no file in this checkout: one of them has not been merged. */
  unmerged: string[];
};

/**
 * Put a branch's own migrations after origin/main's.
 *
 * @param main     origin/main's journal. Taken verbatim; nothing in it moves.
 * @param files    the tag of every `.sql` file in this checkout. A file absent
 *                 from main's journal is one of the branch's own — the files are
 *                 what decide that, so an entry a bad hand-resolution dropped is
 *                 still found, and a file renamed by an earlier run is not
 *                 counted twice.
 * @param sources  journal TEXTS to read the branch's entries from, first match
 *                 winning: the working tree, then git's conflict stages, then
 *                 HEAD. Conflicted and unparseable texts are fine: a conflicted
 *                 one is read side by side, an unparseable one is ignored.
 * @param now      the clock, passed in so the plan is testable.
 * @param base     the journal of the branch this one is stacked on, when that
 *                 is not main. Its entries main lacks are another PR's: kept as
 *                 they are, and not counted as this branch's own.
 */
export function planRestamp(main: Journal, files: readonly string[], sources: readonly string[], now: number, base: Journal = main): RestampPlan {
  const mainTags = new Set(main.entries.map((e) => e.tag));
  const baseOnly = base.entries.filter((e) => !mainTags.has(e.tag));
  const notOwn = new Set([...mainTags, ...baseOnly.map((e) => e.tag)]);
  const onDisk = new Set(files);
  const unmerged = [...main.entries, ...baseOnly].map((e) => e.tag).filter((tag) => !onDisk.has(tag));

  // Everything the sources know about each tag, first source first.
  const known = new Map<string, JournalEntry>();
  for (const text of sources) {
    for (const journal of journalsIn(text)) {
      for (const e of journal.entries) if (!known.has(e.tag)) known.set(e.tag, e);
    }
  }

  const tail = main.entries.at(-1);
  const ownTags = files.filter((tag) => !notOwn.has(tag));
  // A file with no entry anywhere (the resolution dropped it) orders by its own tag.
  const own = ownTags
    .map((tag) => {
      const e = known.get(tag);
      return {
        tag,
        when: e?.when ?? tagMillis(tag) ?? 0,
        before: e?.when ?? null,
        version: e?.version ?? tail?.version ?? "7",
        breakpoints: e?.breakpoints ?? true,
      };
    })
    // Their existing relative order: `db:new` keeps a branch's journal
    // monotonic, so ordering by the `when` each had IS the order they had.
    .sort((a, b) => a.when - b.when || a.tag.localeCompare(b.tag));

  const entries = main.entries.map((e) => ({ ...e }));
  const mainHigh = Math.max(...main.entries.map((e) => e.when));
  const inherited: RestampPlan["inherited"] = [];
  for (const e of baseOnly) {
    const entry = { ...e, idx: (entries.at(-1)?.idx ?? -1) + 1 };
    entries.push(entry);
    inherited.push({ entry, belowMain: e.when <= mainHigh });
  }
  // Above the highest `when` so far, not merely the previous entry's: an
  // inherited entry can sit below main's tail until its own PR re-stamps it.
  let high = Math.max(...entries.map((e) => e.when));
  const taken = new Set(entries.map((e) => e.tag));
  const renames: Rename[] = [];
  const placed: RestampPlan["own"] = [];
  for (const o of own) {
    const prev = entries.at(-1);
    let when = o.when <= high ? nextWhen(high, now) : o.when;
    const name = nameOf(o.tag);
    let tag = tagFor(when, name);
    // Two of the branch's migrations with one name, stamped in the same second,
    // would share a file: step to the next whole second. Still monotonic.
    while (taken.has(tag) && tag !== o.tag) {
      when = (Math.floor(when / 1000) + 1) * 1000;
      tag = tagFor(when, name);
    }
    taken.add(tag);
    const entry: JournalEntry = { idx: (prev?.idx ?? -1) + 1, version: o.version, when, tag, breakpoints: o.breakpoints };
    entries.push(entry);
    high = when;
    placed.push({ from: o.tag, entry, before: o.before });
    if (tag !== o.tag) renames.push({ from: o.tag, to: tag });
  }

  return { journal: { ...main, entries }, renames, own: placed, inherited, unmerged };
}

/** The journal as `db:new` writes it: two-space JSON and a trailing newline. */
export function formatJournal(journal: Journal): string {
  return `${JSON.stringify(journal, null, 2)}\n`;
}

/**
 * Replace every PLAIN mention of `from` with `to` — one standing on its own, not
 * the front of a longer tag (`…_fee` inside `…_fee_waiver`) and not the tail of
 * a longer word. Returns the new text and how many it replaced.
 */
export function rewriteTag(text: string, from: string, to: string): { text: string; count: number } {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "g");
  let count = 0;
  const out = text.replace(pattern, () => {
    count++;
    return to;
  });
  return { text: out, count };
}

/**
 * `bun run db:restamp`'s arguments: `--base <ref>` (or `--base=<ref>`), and
 * `-h`/`--help`, which wins wherever it appears. Anything else is an error, so
 * a mistyped flag stops the command rather than being ignored while it runs.
 */
export function parseRestampArgs(argv: readonly string[]): { help: true } | { help: false; base: string | null } | { error: string } {
  if (argv.includes("-h") || argv.includes("--help")) return { help: true };
  let base: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = arg === "--base" ? argv[++i] : arg.startsWith("--base=") ? arg.slice("--base=".length) : undefined;
    if (value === undefined && arg !== "--base") return { error: `Unknown argument: ${arg}` };
    if (!value || value.startsWith("-")) return { error: "--base needs a ref, e.g. --base origin/claude/some-branch" };
    base = value;
  }
  return { help: false, base };
}
