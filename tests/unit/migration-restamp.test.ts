import { describe, expect, it } from "vitest";

import {
  conflictSides,
  formatJournal,
  journalFault,
  nameOf,
  nextWhen,
  parseRestampArgs,
  planRestamp,
  rewriteTag,
  stampOf,
  tagFor,
  type Journal,
  type JournalEntry,
} from "../../scripts/lib/migration-restamp";

// `bun run db:restamp`'s logic: origin/main's journal and the branch's side in,
// the journal to write and the files to move out. The CLI
// (scripts/dev/restamp-migrations.ts) only reads git and the disk around it.
//
// The fixtures are shaped like the real journal: `when` in epoch ms, the tag
// formatted out of it, `idx` counting up.

const T = Date.parse("2026-09-24T10:00:00.000Z");
const MIN = 60_000;

function entry(idx: number, when: number, name: string): JournalEntry {
  return { idx, version: "7", when, tag: tagFor(when, name), breakpoints: true };
}
function journal(...entries: JournalEntry[]): Journal {
  return { version: "7", dialect: "postgresql", entries };
}
const tags = (j: Journal) => j.entries.map((e) => e.tag);

// main: two landed entries, the newest at T.
const landed = [entry(228, T - 60 * MIN, "equality_prompt_day_only"), entry(229, T, "event_people")];
const MAIN = journal(...landed);
const NOW = T + 30 * MIN;

describe("the stamping rule shared with db:new", () => {
  it("is max(now, last + 1)", () => {
    expect(nextWhen(T, T + 5)).toBe(T + 5);
    expect(nextWhen(T, T - 5 * MIN)).toBe(T + 1); // a clock behind the tail still lands above it
    expect(nextWhen(undefined, T)).toBe(T);
  });

  it("formats the tag out of `when` in UTC, dropping the milliseconds", () => {
    expect(stampOf(Date.parse("2026-09-23T15:58:45.170Z"))).toBe("20260923T155845");
    expect(tagFor(1790179125170, "event_people")).toBe("20260923T155845_event_people");
    expect(nameOf("20260923T155845_event_people")).toBe("event_people");
    expect(nameOf("0131_member_nickname")).toBe("member_nickname");
  });
});

describe("planRestamp", () => {
  it("does nothing when the branch has no migrations of its own", () => {
    const plan = planRestamp(MAIN, tags(MAIN), [formatJournal(MAIN)], NOW);
    expect(plan.journal).toEqual(MAIN);
    expect(plan.renames).toEqual([]);
    expect(plan.own).toEqual([]);
    expect(formatJournal(plan.journal)).toBe(formatJournal(MAIN));
  });

  it("moves one branch entry that sits below main's tail above it, renaming its file", () => {
    // Authored 20 minutes before main's newest landed.
    const ours = entry(229, T - 20 * MIN, "speaker_links");
    const branch = journal(landed[0]!, ours);
    const plan = planRestamp(MAIN, [...tags(MAIN), ours.tag], [formatJournal(branch)], NOW);

    const moved = plan.journal.entries.at(-1)!;
    expect(moved).toEqual({ idx: 230, version: "7", when: NOW, tag: tagFor(NOW, "speaker_links"), breakpoints: true });
    expect(plan.renames).toEqual([{ from: ours.tag, to: moved.tag }]);
    expect(plan.journal.entries.slice(0, 2)).toEqual(landed);
  });

  it("moves two branch entries and keeps their order", () => {
    const first = entry(229, T - 40 * MIN, "alpha");
    const second = entry(230, T - 10 * MIN, "beta");
    const branch = journal(landed[0]!, first, second);
    // Files listed in the opposite order to prove the order comes from `when`, not readdir.
    const plan = planRestamp(MAIN, [second.tag, ...tags(MAIN), first.tag], [formatJournal(branch)], NOW);

    const [a, b] = plan.journal.entries.slice(-2);
    expect([a!.tag, b!.tag]).toEqual([tagFor(NOW, "alpha"), tagFor(NOW + 1, "beta")]);
    expect([a!.idx, b!.idx]).toEqual([230, 231]);
    expect(b!.when).toBe(NOW + 1);
    expect(plan.renames.map((r) => r.from)).toEqual([first.tag, second.tag]);
  });

  it("keeps a branch entry already above main's tail, and only renumbers its idx", () => {
    // Authored after main's newest, landing second: the journal conflicted only
    // because both sides appended idx 229.
    const ours = entry(229, T + 10 * MIN, "later_work");
    const branch = journal(landed[0]!, ours);
    const plan = planRestamp(MAIN, [...tags(MAIN), ours.tag], [formatJournal(branch)], NOW);

    expect(plan.renames).toEqual([]);
    expect(plan.journal.entries.at(-1)).toEqual({ ...ours, idx: 230 });
  });

  it("re-stamps a later branch entry only when an earlier one was moved past it", () => {
    const early = entry(229, T - 10 * MIN, "early");
    const late = entry(230, T + 60 * MIN, "late"); // above NOW, so above wherever `early` lands
    const plan = planRestamp(MAIN, [...tags(MAIN), early.tag, late.tag], [formatJournal(journal(landed[0]!, early, late))], NOW);
    expect(plan.renames).toEqual([{ from: early.tag, to: tagFor(NOW, "early") }]);
    expect(plan.journal.entries.at(-1)).toEqual({ ...late, idx: 231 });
  });

  it("lands above main's tail when the clock is behind it", () => {
    const ours = entry(229, T - 20 * MIN, "skewed");
    const plan = planRestamp(MAIN, [...tags(MAIN), ours.tag], [formatJournal(journal(landed[0]!, ours))], T - 5 * MIN);
    expect(plan.journal.entries.at(-1)!.when).toBe(T + 1);
  });

  it("reads a conflicted journal side by side", () => {
    // What `git merge origin/main` leaves when both sides appended to the tail.
    const ours = entry(229, T - 20 * MIN, "speaker_links");
    const conflicted = [
      "{",
      '  "version": "7",',
      '  "dialect": "postgresql",',
      '  "entries": [',
      ...indent(landed[0]!, "    "),
      "    },",
      "<<<<<<< HEAD",
      ...indent(ours, "    "),
      "=======",
      ...indent(landed[1]!, "    "),
      ">>>>>>> origin/main",
      "    }",
      "  ]",
      "}",
      "",
    ].join("\n");
    expect(journalFault(conflicted)).toBe("still has merge-conflict markers");
    const [oursText, theirsText] = conflictSides(conflicted);
    expect(JSON.parse(oursText).entries.map((e: JournalEntry) => e.tag)).toEqual([landed[0]!.tag, ours.tag]);
    expect(JSON.parse(theirsText).entries.map((e: JournalEntry) => e.tag)).toEqual(tags(MAIN));

    const plan = planRestamp(MAIN, [...tags(MAIN), ours.tag], [conflicted], NOW);
    expect(tags(plan.journal)).toEqual([...tags(MAIN), tagFor(NOW, "speaker_links")]);
    expect(plan.renames).toEqual([{ from: ours.tag, to: tagFor(NOW, "speaker_links") }]);
    expect(journalFault(formatJournal(plan.journal))).toBeNull();
  });

  it("never moves an entry that is on main, whatever the branch's journal says about it", () => {
    // A hand-resolution that re-stamped main's entry to make room: main's wins.
    const ours = entry(229, T - 20 * MIN, "speaker_links");
    const mangled = journal(landed[0]!, ours, { ...landed[1]!, idx: 230, when: T + 99 });
    const plan = planRestamp(MAIN, [...tags(MAIN), ours.tag], [formatJournal(mangled)], NOW);
    expect(plan.journal.entries.slice(0, 2)).toEqual(landed);
  });

  it("finds a migration file whose entry a hand-resolution dropped", () => {
    const orphan = tagFor(T - 20 * MIN, "lost_entry");
    const plan = planRestamp(MAIN, [...tags(MAIN), orphan], [formatJournal(MAIN)], NOW);
    expect(plan.journal.entries.at(-1)!.tag).toBe(tagFor(NOW, "lost_entry"));
  });

  it("names main's migrations this checkout does not have: main was not merged", () => {
    const plan = planRestamp(MAIN, [landed[0]!.tag], [formatJournal(MAIN)], NOW);
    expect(plan.unmerged).toEqual([landed[1]!.tag]);
  });

  it("steps to the next second rather than give two migrations one file", () => {
    const a = entry(229, T - 20 * MIN, "fix");
    const b = entry(230, T - 10 * MIN, "fix");
    const plan = planRestamp(MAIN, [...tags(MAIN), a.tag, b.tag], [formatJournal(journal(landed[0]!, a, b))], NOW);
    const [x, y] = plan.journal.entries.slice(-2);
    expect(x!.tag).not.toBe(y!.tag);
    expect(y!.when).toBeGreaterThan(x!.when);
    expect(journalFault(formatJournal(plan.journal))).toBeNull();
  });
});

describe("planRestamp on a branch stacked on another unmerged PR", () => {
  // The base PR's migration is not on main, but it is not this branch's
  // either: counting "absent from main" as "ours" would rename it here.
  const theirs = entry(230, T - 20 * MIN, "pages_one_state"); // the base PR's, authored before main's tail
  const ours = entry(231, T - 10 * MIN, "pages_footer_derived");
  const BASE = journal(landed[0]!, theirs); // the base branch, not yet merged with main
  const files = [...tags(MAIN), theirs.tag, ours.tag];
  const branch = formatJournal(journal(landed[0]!, theirs, ours));

  it("re-stamps only the branch's own, leaving the base's migration exactly as it is", () => {
    const plan = planRestamp(MAIN, files, [branch], NOW, BASE);

    expect(plan.inherited).toEqual([{ entry: { ...theirs, idx: 230 }, belowMain: true }]);
    expect(plan.renames).toEqual([{ from: ours.tag, to: tagFor(NOW, "pages_footer_derived") }]);
    expect(plan.own.map((o) => o.from)).toEqual([ours.tag]);
    expect(tags(plan.journal)).toEqual([...tags(MAIN), theirs.tag, tagFor(NOW, "pages_footer_derived")]);
    expect(plan.journal.entries.slice(0, 2)).toEqual(landed);
  });

  it("still lands the branch's own above main's tail when the base's sits below it", () => {
    // The clock is behind main's tail: the base's entry is the previous one, and
    // `previous + 1` would put the branch's below main.
    const plan = planRestamp(MAIN, files, [branch], T - 5 * MIN, BASE);
    expect(plan.journal.entries.at(-1)!.when).toBe(T + 1);
  });

  it("lands the branch's own after a base entry that is above main's tail", () => {
    const later = entry(230, T + 40 * MIN, "pages_one_state"); // above NOW
    const plan = planRestamp(MAIN, [...tags(MAIN), later.tag, ours.tag], [formatJournal(journal(...landed, later, ours))], NOW, journal(...landed, later));
    expect(plan.inherited).toEqual([{ entry: { ...later, idx: 230 }, belowMain: false }]);
    expect(plan.journal.entries.at(-1)!.when).toBe(later.when + 1);
    expect(journalFault(formatJournal(plan.journal))).toBeNull();
  });

  it("without the base, takes the base's migration for its own: the defect", () => {
    const plan = planRestamp(MAIN, files, [branch], NOW);
    expect(plan.renames.map((r) => r.from)).toEqual([theirs.tag, ours.tag]);
    expect(plan.inherited).toEqual([]);
  });

  it("names a base migration this checkout does not have: the base was not merged", () => {
    const plan = planRestamp(MAIN, [...tags(MAIN), ours.tag], [branch], NOW, BASE);
    expect(plan.unmerged).toEqual([theirs.tag]);
  });
});

describe("parseRestampArgs", () => {
  it("reads --base either way, and defaults to none", () => {
    expect(parseRestampArgs([])).toEqual({ help: false, base: null });
    expect(parseRestampArgs(["--base", "origin/claude/x"])).toEqual({ help: false, base: "origin/claude/x" });
    expect(parseRestampArgs(["--base=origin/claude/x"])).toEqual({ help: false, base: "origin/claude/x" });
  });
  it("answers --help and -h wherever they appear", () => {
    expect(parseRestampArgs(["--help"])).toEqual({ help: true });
    expect(parseRestampArgs(["--base", "x", "-h"])).toEqual({ help: true });
  });
  it("refuses an unknown argument, and --base with no ref", () => {
    expect(parseRestampArgs(["--bsae", "x"])).toEqual({ error: "Unknown argument: --bsae" });
    expect(parseRestampArgs(["main"])).toEqual({ error: "Unknown argument: main" });
    expect(parseRestampArgs(["--base"])).toHaveProperty("error");
    expect(parseRestampArgs(["--base="])).toHaveProperty("error");
  });
});

describe("journalFault", () => {
  it("passes a journal in order", () => {
    expect(journalFault(formatJournal(MAIN))).toBeNull();
  });
  it("names an entry whose `when` goes backwards", () => {
    const ours = entry(230, T - 20 * MIN, "speaker_links");
    expect(journalFault(formatJournal(journal(...landed, ours)))).toMatch(/goes backwards: .*speaker_links/);
  });
  it("names a journal that no longer parses", () => {
    expect(journalFault('{ "entries": [ }')).toMatch(/^is not valid JSON/);
  });
});

describe("rewriteTag", () => {
  it("rewrites plain mentions and leaves a longer tag that starts the same alone", () => {
    const from = "20260924T093000_fee";
    const text = `see ${from}.sql and \`${from}\`; not ${from}_waiver or x${from}`;
    const { text: out, count } = rewriteTag(text, from, "20260924T103000_fee");
    expect(count).toBe(2);
    expect(out).toBe(`see 20260924T103000_fee.sql and \`20260924T103000_fee\`; not ${from}_waiver or x${from}`);
  });
});

function indent(e: JournalEntry, pad: string): string[] {
  // One entry as the journal prints it, without its closing brace (the
  // conflict hunk git makes ends before it).
  return JSON.stringify(e, null, 2)
    .split("\n")
    .slice(0, -1)
    .map((line) => pad + line);
}
