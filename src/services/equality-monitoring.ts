import { and, eq, inArray, sql, type SQL, ne } from "drizzle-orm";

import { db } from "../db/client.js";
import { members, memberships, membershipTiers } from "../db/schema/index.js";
import { equalityPrompts, equalityResponses } from "../db/schema/index.js";
import {
  accessBand,
  EQUALITY_FACET_KEYS,
  EQUALITY_FACET_MASK,
  EQUALITY_MIN_PEOPLE,
  EQUALITY_QUESTIONS,
  EQUALITY_STAMPS,
  equalityCycle,
  isValidAnswer,
  pronounBand,
  roundFigure,
  SUPPRESSED_LABEL,
  type EqualityDescribeKey,
  type EqualityFacetKey,
  SUPPRESSION_THRESHOLD,
  type EqualityQuestionKey,
  yearsBand,
} from "../lib/equality-monitoring.js";
import { effectiveCountry, nationBucketOf } from "../lib/placed-country.js";
import { UK_CANONICAL } from "../lib/countries.js";
import { equalitySurveyEnabled } from "./settings.js";

/**
 * Equality monitoring (design §79). The answers go in one table, the record of
 * who was asked goes in another, and there is no way to get from one to the
 * other.
 *
 * 🛑 THE SEPARATION IS THE FEATURE. Everything else here — the suppression, the
 * "asked once a cycle", the report — is ordinary code. What makes the form
 * honest is that `submit()` writes the answers with no member id, in a different
 * statement from the one that records the member answered, and stores a month
 * rather than a moment so the two cannot be lined up by their clocks.
 *
 * 🛑 NOTHING ELSE IN HARBOUR MAY QUERY `equality_responses` (rule 07). Not a
 * facet, not a segment, not a saved view, not a member record. One report owns
 * the aggregate; that is the whole surface.
 *
 * Three decisions belong to the trustees and none changes this code: the lawful
 * basis, the retention period, and whether the totals are published. Until they
 * answer, the survey is switched off in Settings (`shouldAskEquality`).
 * Retention is a delete by cycle when they answer, which is safe precisely
 * because no row belongs to anybody.
 */

export type EqualityAnswers = Partial<Record<EqualityQuestionKey, string>> & Partial<Record<EqualityDescribeKey, string>>;

/** The six stamps, for one member, at the moment they answer. */
export type EqualityStampValues = {
  stampedCountry: string | null;
  stampedUkNation: string | null;
  stampedTier: string | null;
  stampedPronouns: string;
  stampedAccessNeeds: string;
  stampedYearsBand: string;
};

/**
 * The six coarse facts to write beside one member's answers.
 *
 * 🛑 Read here, once, and shared with the seed: the dev seed stamps its
 * fabricated responses exactly as a real submission would, or the report
 * demonstrates against data no submission could produce. Takes a list so that
 * seeding seven hundred is one query.
 *
 * COUNTRY IS THE PLACED COUNTRY: `effectiveCountry`, the geocoder's answer when
 * the address placed, what the member typed only when nothing placed. The
 * nation is stamped only inside the UK, and a UK member nothing could place in a
 * nation is the rail's "No postcode", as Members by country files them.
 *
 * TENURE IS THE EARLIEST membership row's start, not the live one's: a rejoiner
 * has been a member since the first time.
 */
export async function equalityStampsFor(memberIds: string[], now: Date = new Date()): Promise<Map<string, EqualityStampValues>> {
  const out = new Map<string, EqualityStampValues>();
  if (memberIds.length === 0) return out;

  const rows = await db
    .select({
      id: members.id,
      country: members.country,
      placedCountry: members.placedCountry,
      placedNation: members.placedNation,
      pronouns: members.pronouns,
      accessNeeds: members.accessNeeds,
    })
    .from(members)
    .where(inArray(members.id, memberIds));

  // The membership half in its own query, reduced in TypeScript. A correlated
  // sub-select reads better and does not survive drizzle: `${members.id}` inside
  // an `sql` template renders as a bare `"id"`, which is ambiguous against the
  // `memberships` row the sub-select is scanning, and Postgres resolves it to
  // the inner table — so every member would have matched every membership.
  const held = await db
    .select({ memberId: memberships.memberId, startedAt: memberships.startedAt, tier: membershipTiers.name })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(inArray(memberships.memberId, memberIds));

  const latestTier = new Map<string, { at: number; tier: string }>();
  const firstStart = new Map<string, Date>();
  for (const h of held) {
    const at = h.startedAt ? h.startedAt.getTime() : -Infinity;
    const best = latestTier.get(h.memberId);
    if (!best || at > best.at) latestTier.set(h.memberId, { at, tier: h.tier });
    if (h.startedAt) {
      const earliest = firstStart.get(h.memberId);
      if (!earliest || h.startedAt < earliest) firstStart.set(h.memberId, h.startedAt);
    }
  }

  for (const r of rows) {
    const country = effectiveCountry(r);
    out.set(r.id, {
      stampedCountry: country,
      stampedUkNation: country === UK_CANONICAL ? nationBucketOf(r.placedNation) : null,
      stampedTier: latestTier.get(r.id)?.tier ?? null,
      stampedPronouns: pronounBand(r.pronouns),
      stampedAccessNeeds: accessBand(r.accessNeeds),
      stampedYearsBand: yearsBand(firstStart.get(r.id) ?? null, now),
    });
  }
  return out;
}

/**
 * Record one member's answers and mark them as having responded.
 *
 * The member id is used to write the prompt row and to READ the six stamps, and
 * is never carried into the answer row. Unknown option values are dropped rather
 * than stored: an answer that is not on the form cannot be counted, and storing
 * it would put free text from a hand-made request into a special-category table.
 *
 * 🛑 THE STAMPS ARE WRITTEN HERE OR NEVER. `equality_responses` has no route to
 * a person and must never gain one, so a fact not written beside the answers as
 * they are given can never be added afterwards — there is nobody left to ask.
 * That is why the read happens before the insert and why a member who has since
 * moved, changed tier or left does not change a row already written: the stamp
 * is what was true when they answered, which is what the cycle's report is about.
 *
 * 🛑 ONE ANSWER A CYCLE, AND THE CHECK IS THE PROMPT WRITE. Only the call that
 * turns this member's prompt to `responded` stores an answer, so two presses
 * cannot both. It is one statement on the prompt row alone, never a transaction
 * with the answer: rows written in one transaction carry its id, which would
 * pair an answer with a person.
 */
export async function submitEqualityResponse(memberId: string, answers: EqualityAnswers, now: Date = new Date()): Promise<void> {
  const cycle = equalityCycle(now);
  const clean: Record<string, string | null> = {};
  for (const q of EQUALITY_QUESTIONS) {
    const value = answers[q.key];
    clean[q.key] = value && isValidAnswer(q.key, value) ? value : null;
    if (q.describe) {
      // The box only means anything beside the option it belongs to.
      const wanted = clean[q.key] === q.describe.shownFor;
      const text = answers[q.describe.key]?.trim();
      clean[q.describe.key] = wanted && text ? text.slice(0, 200) : null;
    }
  }

  const stamps = (await equalityStampsFor([memberId], now)).get(memberId);

  const [claimed] = await db
    .insert(equalityPrompts)
    .values({ memberId, cycle, state: "responded", updatedAt: now })
    .onConflictDoUpdate({
      target: [equalityPrompts.memberId, equalityPrompts.cycle],
      set: { state: "responded", updatedAt: now },
      setWhere: ne(equalityPrompts.state, "responded"),
    })
    .returning({ cycle: equalityPrompts.cycle });
  if (!claimed) return;

  try {
    await db.insert(equalityResponses).values({
      cycle,
      // The first of the month, never the moment. See the schema comment.
      submittedMonth: `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`,
      ...clean,
      ...(stamps ?? {}),
    });
  } catch (e) {
    // Nothing was stored, so they may be asked again.
    await recordEqualityPrompt(memberId, "pending", now);
    throw e;
  }
}

/** Mark that this member was asked, and what they did about it. Never what they said. */
export async function recordEqualityPrompt(
  memberId: string,
  state: "pending" | "responded" | "skipped",
  now: Date = new Date(),
): Promise<void> {
  const cycle = equalityCycle(now);
  await db
    .insert(equalityPrompts)
    .values({ memberId, cycle, state, updatedAt: now })
    .onConflictDoUpdate({
      target: [equalityPrompts.memberId, equalityPrompts.cycle],
      set: { state, updatedAt: now },
    });
}

/**
 * Rewrite `equality_responses` in random physical order.
 *
 * 🛑 THIS IS WHAT STOPS THE POSITIONAL JOIN. Rows sit in the heap in INSERT
 * order, `submitEqualityResponse` writes the prompt row and then the answer row
 * in the same request, so
 *
 *     row_number() over (order by ctid)  on the answers
 *     row_number() over (order by updated_at) on the prompts
 *
 * would pair them exactly, with no clock needed. `pg_dump` emits COPY in heap
 * order, so the nightly backup, any restore and any developer's `psql` would
 * carry the join, and it is the one route to the free-text describe boxes.
 *
 * After this runs the physical order carries nothing. The residual window is the
 * responses given since the last run, which is why it is nightly and
 * unconditional.
 *
 * 🛑 THREE STATEMENTS IN A TRANSACTION, NOT ONE DATA-MODIFYING CTE. The obvious
 * `with d as (delete … returning *) insert … select * from d order by random()`
 * runs both halves under ONE snapshot, so the INSERT's uniqueness check can
 * still see the rows the DELETE is removing and fail on the primary key.
 *
 * 🛑 THE LOCK COMES FIRST. An answer committed between the copy and the delete
 * would be deleted and never put back; with the lock it waits for the commit and
 * is added afterwards. Reads are not blocked.
 */
export async function shuffleEqualityResponses(): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local lock_timeout = '5s'`);
    await tx.execute(sql`lock table equality_responses in exclusive mode`);
    await tx.execute(sql`create temporary table equality_shuffle on commit drop as select * from equality_responses order by random()`);
    await tx.execute(sql`delete from equality_responses`);
    const rows = await tx.execute<{ id: string }>(sql`insert into equality_responses select * from equality_shuffle returning id`);
    return rows.length;
  });
}

/**
 * Whether to ask this member at all. Asked at joining and once a year and never
 * in between (rule 06) — a repeated prompt reads as a condition of membership.
 *
 * 🛑 AND NOBODY WHILE THE SURVEY IS SWITCHED OFF in Settings, which it is until
 * the trustees settle the lawful basis and retention. This one predicate draws
 * the wizard's survey page and its rail entry and guards the route that stores
 * answers, so off means the page is absent and a POST stores nothing. Answers
 * already held are untouched and the report still reads them.
 */
export async function shouldAskEquality(memberId: string, now: Date = new Date()): Promise<boolean> {
  if (!(await equalitySurveyEnabled())) return false;
  const [row] = await db
    .select({ state: equalityPrompts.state })
    .from(equalityPrompts)
    .where(and(eq(equalityPrompts.memberId, memberId), eq(equalityPrompts.cycle, equalityCycle(now))))
    .limit(1);
  return !row || row.state === "pending";
}

export type EqualityCell = { value: string; label: string; count: number | null; suppressed: boolean };
export type EqualityBreakdown = { key: EqualityQuestionKey; question: string; cells: EqualityCell[]; answered: number };

/** What the report is filtered to: per stamped dimension, the ticked values (OR
 *  within a dimension, AND between them — the house facet rule). */
export type EqualityFilter = Partial<Record<EqualityFacetKey, string[]>>;

/** One option in the report's filter panel. `count` is null below
 *  `EQUALITY_FACET_MASK`, because publishing it would publish a group the
 *  suppression threshold hides. */
export type EqualityFacetOption = { value: string; count: number | null; live: boolean; selected: boolean };
export type EqualityFacetGroup = { key: EqualityFacetKey; label: string; options: EqualityFacetOption[] };

/** What people typed in one describe box. `answers` is null while fewer than
 *  `SUPPRESSION_THRESHOLD` people have typed in it; a `count` is null below the
 *  same figure. */
export type EqualityTyped = {
  /** The question whose "another …" option the box belongs to. */
  question: EqualityQuestionKey;
  label: string;
  answers: { text: string; count: number | null }[] | null;
};

export type EqualityAggregate = {
  cycle: string;
  /** Whether this view may be drawn at all — see the floor. */
  reportable: boolean;
  /** How many responses match the filter. NULL when the view is not reportable:
   *  the count IS the thing being withheld. */
  responses: number | null;
  /** How many responses the whole cycle holds, filter or no filter. It is what
   *  a filtered count is a fraction OF, and it is published on the unfiltered
   *  view anyway, so it discloses nothing the report does not already say. */
  cycleResponses: number;
  asked: number;
  /** Responses ÷ asked, as a percentage. Null when nobody has been asked yet,
   *  and null under any filter — `asked` cannot be filtered, so the ratio would
   *  divide a filtered numerator by an unfiltered denominator. */
  responseRate: number | null;
  suppressedCells: number;
  breakdowns: EqualityBreakdown[];
  /** Empty under a filter and on a withheld view (`typedAnswers`). */
  typed: EqualityTyped[];
  facets: EqualityFacetGroup[];
  filtered: boolean;
  /** Responses this cycle carrying no stamps — recorded before they existed, so
   *  no filter can reach them. Null while a filter is on (it describes the whole
   *  cycle, not the slice). */
  unstamped: number | null;
};

/** The filter's SQL, as `and`-ed `in (…)` clauses over the stamped columns. */
function filterSql(filter: EqualityFilter, skip?: EqualityFacetKey): SQL[] {
  const out: SQL[] = [];
  for (const key of EQUALITY_FACET_KEYS) {
    if (key === skip) continue;
    const values = (filter[key] ?? []).filter((v) => v.trim() !== "");
    if (values.length === 0) continue;
    // Spelled out rather than `in ${values}`: an array handed to the template
    // becomes ONE parameter, and `col in $1` against a text column is a type
    // error rather than a filter.
    out.push(sql`${sql.identifier(EQUALITY_STAMPS[key].column)} in (${sql.join(values.map((v) => sql`${v}`), sql`, `)})`);
  }
  return out;
}

const whereOf = (cycle: string, clauses: SQL[]): SQL =>
  sql.join([sql`cycle = ${cycle}`, ...clauses], sql` and `);

async function countMatching(cycle: string, clauses: SQL[]): Promise<number> {
  const rows = await db.execute<{ n: number }>(sql`select count(*)::int as n from equality_responses where ${whereOf(cycle, clauses)}`);
  return Number(rows[0]?.n ?? 0);
}

/**
 * The filter panel for one filter state.
 *
 * `ticked` is which values to mark as selected, and defaults to `filter` itself.
 * They come apart on a withheld view, where the OPTIONS are counted over the
 * whole cycle (so the rail cannot describe the slice it is refusing to draw)
 * while the ticks still show what is on, so there is something to untick.
 *
 * 🛑 The counts are masked at `EQUALITY_FACET_MASK`, which is the promise, not
 * the floor: the survey tells the member any group of fewer than ten is
 * reported as "fewer than 10". A masked count comes back null.
 */
async function facetsFor(cycle: string, filter: EqualityFilter, ticked: EqualityFilter = filter): Promise<EqualityFacetGroup[]> {
  const facets: EqualityFacetGroup[] = [];
  for (const key of EQUALITY_FACET_KEYS) {
    const column = sql.identifier(EQUALITY_STAMPS[key].column);
    const rows = await db.execute<{ value: string | null; n: number }>(
      sql`select ${column} as value, count(*)::int as n
            from equality_responses
           where ${whereOf(cycle, filterSql(filter, key))} and ${column} is not null
           group by 1 order by 2 desc, 1 asc`,
    );
    const selected = new Set(ticked[key] ?? []);
    const options: EqualityFacetOption[] = rows
      .filter((r) => r.value)
      .map((r) => ({
        value: String(r.value),
        // 🛑 ROUNDED, LIKE EVERY OTHER PUBLISHED FIGURE. The rail is a column
        // of headcounts; leaving it exact would hand back by the rail what the
        // table's rounding withholds.
        count: Number(r.n) >= EQUALITY_FACET_MASK ? roundFigure(Number(r.n)) : null,
        live: Number(r.n) > 0,
        selected: selected.has(String(r.value)),
      }));
    // A ticked value the current filter has counted out of existence still has
    // to render, or there is no way to untick it.
    for (const value of selected) if (!options.some((o) => o.value === value)) options.push({ value, count: null, live: true, selected: true });
    facets.push({ key, label: EQUALITY_STAMPS[key].label, options });
  }
  return facets;
}

/**
 * The aggregate: totals only, small cells suppressed, and the ONE place raw
 * counts exist. The CSV, the print view and the screen all read this.
 *
 * 🛑 TWO GUARDS, AND THEY DO DIFFERENT JOBS.
 *
 * `suppress()` runs inside every view: any group of fewer than ten is published
 * as "fewer than 10", plus the second-smallest so a lone hidden cell is not
 * recoverable by subtraction.
 *
 * THE DENOMINATOR FLOOR makes free filtering survivable. Per-cell suppression
 * alone leaks the moment the report can be sliced: two filters one facet apart
 * differ by one person, and the difference hands back the suppressed cell. So if
 * fewer than `EQUALITY_MIN_PEOPLE` responses match the filter, this returns
 * `reportable: false` and NOTHING ELSE: no breakdowns, no suppressed cells, not
 * even the response count.
 *
 * The facet counts are masked at `EQUALITY_FACET_MASK`: still computed, because
 * the panel has to stay usable and a ticked option must stay untickable, but
 * null below it.
 */
export async function equalityAggregate(cycle: string = equalityCycle(), filter: EqualityFilter = {}): Promise<EqualityAggregate> {
  const clauses = filterSql(filter);
  const filtered = clauses.length > 0;
  const responses = await countMatching(cycle, clauses);
  const cycleTotal = filtered ? await countMatching(cycle, []) : responses;

  const [asked] = await db
    .select({ n: sql<number>`count(*)` })
    .from(equalityPrompts)
    .where(eq(equalityPrompts.cycle, cycle));
  const askedCount = Number(asked?.n ?? 0);

  // The filter panel. Each dimension is counted with the OTHER dimensions applied
  // and its own selections lifted, which is the house facet rule: a group shows
  // what each of its options would give you, not what it gives you now.
  const facets = await facetsFor(cycle, filter);

  // 🛑 A TICKED VALUE TOO SMALL TO PRINT MAKES THE VIEW UNDRAWABLE. The floor
  // guards a small view, but two LARGE views can be subtracted: "all nine
  // countries" and "all nine but Jersey" are each reportable, and their
  // difference is one member's answers. Neither end of that pair is drawable if
  // any selection naming a masked value is refused, and the figure that says so
  // is already computed: each option's own count under the rest of the filter.
  //
  // It composes across dimensions for the same reason. It does NOT close
  // inclusion-exclusion over two dimensions at once, which needs a floor on
  // every conjunction the grammar can express; rounding does (docs/reports.md).
  const tooSmallToSelect = facets.some((g) => g.options.some((o) => o.selected && o.count == null));

  if (responses < EQUALITY_MIN_PEOPLE || tooSmallToSelect) {
    // 🛑 THE RAIL OF A WITHHELD VIEW IS THE UNFILTERED ONE. Built from the slice,
    // it would publish what the refusal withholds: an option is listed only when a
    // row holds it, so at this size listing IS disclosure (one respondent's whole
    // stamped row). The rail's job is the way back out, and the unfiltered rail
    // does it.
    const escape = await facetsFor(cycle, {}, filter);
    return { cycle, cycleResponses: roundFigure(cycleTotal), reportable: false, responses: null, asked: roundFigure(askedCount), responseRate: null, suppressedCells: 0, breakdowns: [], typed: [], facets: escape, filtered, unstamped: null };
  }

  const breakdowns: EqualityBreakdown[] = [];
  let suppressedCells = 0;
  for (const q of EQUALITY_QUESTIONS) {
    const column = sql.identifier(columnName(q.key));
    const rows = await db.execute<{ value: string | null; n: number }>(
      sql`select ${column} as value, count(*)::int as n from equality_responses where ${whereOf(cycle, clauses)} and ${column} is not null group by 1`,
    );
    const counts = new Map<string, number>();
    for (const r of rows) if (r.value) counts.set(r.value, Number(r.n));

    const cells = suppress(q.options.map((o) => ({ value: o.value, label: o.label, raw: counts.get(o.value) ?? 0 })));
    suppressedCells += cells.filter((c) => c.suppressed).length;
    breakdowns.push({
      key: q.key,
      question: q.question,
      cells,
      answered: [...counts.values()].reduce((a, b) => a + b, 0),
    });
  }

  // Rows from before the stamps existed. Reported as a caveat on the unfiltered
  // view only: under a filter it would be a count of rows the filter cannot see,
  // stated beside a slice it has nothing to do with.
  const unstamped = filtered
    ? null
    : await countMatching(cycle, [sql`${sql.identifier(EQUALITY_STAMPS.tier.column)} is null and ${sql.identifier(EQUALITY_STAMPS.country.column)} is null`]);

  return {
    cycle,
    cycleResponses: roundFigure(cycleTotal),
    reportable: true,
    responses: roundFigure(responses),
    asked: roundFigure(askedCount),
    // 🛑 NOT UNDER A FILTER. `equality_prompts` records who was ASKED and carries
    // no stamps (it must not — it is the member-linked half), so a filtered
    // numerator over an unfiltered denominator would read as a response rate and
    // be an arbitrary fraction.
    // From the ROUNDED pair, so the rate cannot be used to recover either of
    // them: an exact rate over a rounded denominator gives the numerator back.
    responseRate: !filtered && askedCount > 0 ? Math.round((roundFigure(responses) / roundFigure(askedCount)) * 100) : null,
    suppressedCells,
    breakdowns,
    // 🛑 NEVER UNDER A FILTER. Exact words cannot be rounded: two large views
    // one person apart would differ by what that person typed, and would tie it
    // to the stamped facts the filter names.
    typed: filtered ? [] : await typedAnswers(cycle),
    facets,
    filtered,
    unstamped: unstamped == null ? null : roundFigure(unstamped),
  };
}

/**
 * The describe boxes, one list each.
 *
 * 🛑 NOTHING THAT LINES ONE LIST UP WITH ANOTHER, or with a person: each box is
 * read on its own, as text and a count, with no id or month, and put in
 * alphabetical order, so the order says nothing about when an answer came in.
 * Identical answers (ignoring case and spacing) are one line.
 */
async function typedAnswers(cycle: string): Promise<EqualityTyped[]> {
  const order = new Intl.Collator("en-GB");
  const out: EqualityTyped[] = [];
  for (const q of EQUALITY_QUESTIONS) {
    if (!q.describe) continue;
    const column = sql.identifier(columnName(q.describe.key));
    const rows = await db.execute<{ value: string; n: number }>(
      sql`select ${column} as value, count(*)::int as n from equality_responses where cycle = ${cycle} and ${column} is not null group by 1`,
    );
    const merged = new Map<string, { text: string; n: number }>();
    // Sorted first, so the spelling a line shows does not depend on row order.
    for (const r of [...rows].sort((a, b) => (a.value < b.value ? -1 : 1))) {
      const text = r.value.normalize("NFC").replace(/\s+/g, " ").trim();
      const key = text.toLocaleLowerCase("en-GB");
      const held = merged.get(key);
      if (held) held.n += Number(r.n);
      else merged.set(key, { text, n: Number(r.n) });
    }
    const people = [...merged.values()].reduce((sum, a) => sum + a.n, 0);
    out.push({
      question: q.key,
      label: q.describe.label,
      answers:
        people < SUPPRESSION_THRESHOLD
          ? null
          : [...merged.values()]
              .sort((a, b) => order.compare(a.text, b.text))
              .map((a) => ({ text: a.text, count: a.n < SUPPRESSION_THRESHOLD ? null : roundFigure(a.n) })),
    });
  }
  return out;
}

/**
 * Design rule 03: any group of fewer than ten is published as "fewer than 10".
 *
 * 🛑 AND THE SECOND PASS, WHICH THE RULE DOES NOT STATE BUT NEEDS. Primary
 * suppression alone leaks: with a question total published beside the cells,
 * a SINGLE suppressed cell is recoverable by subtracting the ones that are
 * shown. So whenever exactly one cell would be hidden, the next-smallest is
 * hidden with it. That is the whole reason the counts are computed here rather
 * than in the view — the raw figure never leaves this function.
 *
 * A zero is left visible. "Nobody chose this" identifies nobody, and hiding it
 * would say the opposite of what is true.
 */
function suppress(cells: { value: string; label: string; raw: number }[]): EqualityCell[] {
  const small = cells.filter((c) => c.raw > 0 && c.raw < SUPPRESSION_THRESHOLD);
  const hidden = new Set(small.map((c) => c.value));
  if (hidden.size === 1) {
    const next = cells
      .filter((c) => !hidden.has(c.value) && c.raw > 0)
      .sort((a, b) => a.raw - b.raw)[0];
    if (next) hidden.add(next.value);
  }
  // 🛑 THE DECISION IS ON THE TRUE COUNT, THE PUBLICATION IS ROUNDED. Rounding
  // first would push a group of eight up to ten and publish it.
  return cells.map((c) => ({
    value: c.value,
    label: c.label,
    count: hidden.has(c.value) ? null : roundFigure(c.raw),
    suppressed: hidden.has(c.value),
  }));
}

export { SUPPRESSED_LABEL };

function columnName(key: EqualityQuestionKey | EqualityDescribeKey): string {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}
