import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { equalityPrompts, equalityResponses } from "../../src/db/schema/equality.js";
import {
  ACCESS_BANDS,
  accessBand,
  EQUALITY_FACET_KEYS,
  EQUALITY_FACET_MASK,
  EQUALITY_MIN_PEOPLE,
  EQUALITY_QUESTIONS,
  EQUALITY_STAMPS,
  PREFER_NOT_TO_SAY,
  PRONOUN_BANDS,
  pronounBand,
  SUPPRESSION_THRESHOLD,
  YEARS_BANDS,
  yearsBand,
} from "../../src/lib/equality-monitoring.js";

/**
 * The equality monitoring form makes three promises above its first question,
 * and design's own rule is that a reassurance with no mechanism beside it is
 * what makes members stop answering.
 *
 * 🛑 THIS FILE IS THE MECHANISM. The separation is built as an ABSENCE — no
 * member column, no foreign key, no timestamp — and an absence is exactly the
 * kind of thing a later change removes without anybody noticing. A feature
 * request to "show a member their own answers", or an innocent `createdAt` added
 * for tidiness, would each quietly undo it. Both fail here.
 */
describe("equality monitoring: the answers cannot reach a person", () => {
  const cols = getTableColumns(equalityResponses);
  const config = getTableConfig(equalityResponses);

  it("has no foreign key to any other table", () => {
    expect(config.foreignKeys, `${getTableName(equalityResponses)} must have no foreign keys — a join is exactly what the form promises does not exist`).toHaveLength(0);
  });

  it("has no column that names a member", () => {
    const suspicious = Object.keys(cols).filter((name) => /member|person|user|email|account/i.test(name));
    expect(suspicious, "a column naming a person is the separation being undone").toEqual([]);
  });

  it("stores a month and never a moment", () => {
    // Two tables with no foreign key are still joinable by their clocks: order
    // both by submission time and the rows pair up. A date column cannot do that
    // at the resolution needed to identify anybody.
    const timestamps = Object.entries(cols)
      .filter(([, c]) => c.columnType.toLowerCase().includes("timestamp"))
      .map(([name]) => name);
    expect(timestamps, "a timestamp re-links the answers to equality_prompts by ordering alone").toEqual([]);
    expect(cols.submittedMonth?.columnType.toLowerCase()).toContain("date");
  });

  it("only the prompts table knows who was asked", () => {
    const promptCols = Object.keys(getTableColumns(equalityPrompts));
    expect(promptCols).toContain("memberId");
    // And it holds no answer: it records that somebody was asked and what they
    // did about it, which is what the response rate and the once-a-cycle rule
    // need, and nothing else.
    const answerKeys = EQUALITY_QUESTIONS.map((q) => q.key);
    expect(promptCols.filter((c) => answerKeys.includes(c as never))).toEqual([]);
  });
});

/**
 * The stamps, the only facts in this table that are ABOUT the member. They are
 * what lets the report answer "how many women are in Scotland", and every one
 * of them is a band or a name from a short list — because the row is
 * permanent, unowned and unerasable, and free text in it would identify
 * somebody for ever.
 *
 * 🛑 THE SHAPE TEST ABOVE IS WHY THE COLUMNS ARE NAMED AS THEY ARE. It fails any
 * column matching /member|person|user|email|account/, which is the guard that
 * keeps this table honest — so `stamped_membership_type` and
 * `stamped_years_member` would each mean weakening it, and the columns are
 * `stamped_tier` and `stamped_years_band` instead.
 */
describe("the stamped facts", () => {
  const cols = getTableColumns(equalityResponses);

  it("has a column for every facet the report offers, and no facet without one", () => {
    const stamped = Object.keys(cols).filter((c) => c.startsWith("stamped"));
    const declared = EQUALITY_FACET_KEYS.map((k) => EQUALITY_STAMPS[k].column.replace(/_(.)/g, (_, c: string) => c.toUpperCase()));
    expect(stamped.sort()).toEqual(declared.sort());
  });

  it("stores every stamp as text — never a date, a number or an id", () => {
    for (const [name, col] of Object.entries(cols)) {
      if (!name.startsWith("stamped")) continue;
      expect(col.columnType.toLowerCase(), `${name} must be text`).toContain("text");
      expect(col.notNull, `${name} must stay nullable — a row from before the stamps cannot be backfilled`).toBe(false);
    }
  });

  it("bands pronouns rather than storing what the member typed", () => {
    expect(pronounBand("She/Her")).toBe("she/her");
    expect(pronounBand(" he / him ")).toBe("he/him");
    expect(pronounBand("they/them")).toBe("they/them");
    // Neither of the two it is built from, so it is neither of them.
    expect(pronounBand("she/they")).toBe("Another form");
    expect(pronounBand("Ey/em")).toBe("Another form");
    expect(pronounBand("")).toBe("Not recorded");
    expect(pronounBand(null)).toBe("Not recorded");
    // Whatever somebody writes, it lands in the closed set.
    for (const raw of ["she/her", "anything at all", "", "他/她"]) expect(PRONOUN_BANDS).toContain(pronounBand(raw));
  });

  it("records only WHETHER access needs exist, never the words", () => {
    expect(accessBand("Step-free access and a hearing loop.")).toBe("Recorded");
    expect(accessBand("   ")).toBe("None recorded");
    expect(accessBand(null)).toBe("None recorded");
    for (const raw of ["x", "", null]) expect(ACCESS_BANDS).toContain(accessBand(raw));
  });

  it("bands how long they have been a member, never the join date", () => {
    const now = new Date("2026-09-19T00:00:00Z");
    expect(yearsBand("2026-06-01T00:00:00Z", now)).toBe("Under a year");
    expect(yearsBand("2024-06-01T00:00:00Z", now)).toBe("1–3 years");
    expect(yearsBand("2019-06-01T00:00:00Z", now)).toBe("4–9 years");
    expect(yearsBand("2005-06-01T00:00:00Z", now)).toBe("10 years or more");
    expect(yearsBand(null, now)).toBe("Not recorded");
    expect(yearsBand("not a date", now)).toBe("Not recorded");
    for (const raw of [null, "2020-01-01T00:00:00Z"]) expect(YEARS_BANDS).toContain(yearsBand(raw, now));
  });

  it("🛑 never ASKS for a fact the Society already holds", () => {
    // The five stamped facts are read from the member's record, so the survey
    // must not ask for any of them: asking again would frustrate people. Age band
    // is deliberately NOT one: nothing in Harbour holds a date of birth, so the
    // survey is the only source of it — and the day a date of birth is added,
    // this question goes.
    const asked = EQUALITY_QUESTIONS.map((q) => `${q.question} ${q.options.map((o) => o.label).join(" ")}`).join(" ").toLowerCase();
    for (const forbidden of ["pronoun", "region", "membership type", "access need", "how long have you been a member", "which country", "date of birth"]) {
      expect(asked, `the survey must not ask about ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("🛑 keeps the denominator floor AT OR ABOVE the cell threshold", () => {
    // The floor decides whether a VIEW may be drawn; the threshold decides
    // whether a CELL inside a drawn view may be published.
    //
    // 🛑 THE FLOOR IS NEVER BELOW THE THRESHOLD. Below the threshold, a drawn
    // view can publish no count at all — every non-zero cell reads "fewer than
    // 10" — so the only figures in it are the ZEROS that `suppress()`
    // deliberately leaves visible, and a zero over five named people says none of
    // them chose that answer. The office may still move the floor; it may not
    // move it under here.
    expect(EQUALITY_MIN_PEOPLE).toBeGreaterThanOrEqual(SUPPRESSION_THRESHOLD);
    // And the rail masks at the threshold, because that is the number the
    // survey's own panel promises the member.
    expect(EQUALITY_FACET_MASK).toBe(SUPPRESSION_THRESHOLD);
  });

  it("🛑 gives the PROMPTS table a day and never a moment, either", () => {
    // The answers store a month so the two tables cannot be lined up by their
    // clocks. The prompts table is the member-linked half, written microseconds
    // after the answer row in the same request, so a full timestamp on it would
    // pair the two exactly by ordering one against the other. Nothing needs finer
    // than a day.
    const updatedAt = getTableColumns(equalityPrompts).updatedAt;
    expect(updatedAt?.columnType.toLowerCase(), "a sub-day clock here re-links the two tables by ordering alone").toContain("date");
    expect(updatedAt?.columnType.toLowerCase()).not.toContain("timestamp");
  });
});

describe("every question offers a way not to answer", () => {
  it.each(EQUALITY_QUESTIONS.map((q) => [q.number, q]))("%s has a real prefer-not-to-say option", (_n, q) => {
    // Design §79: it is a real option in every set, never the absence of an
    // answer. NULL means the question was passed over and is a different fact.
    expect(q.options.map((o) => o.value)).toContain(PREFER_NOT_TO_SAY);
  });

  it.each(EQUALITY_QUESTIONS.filter((q) => q.options.some((o) => /another/i.test(o.label))).map((q) => [q.number, q]))(
    "%s gives its 'another …' option somewhere to write",
    (_n, q) => {
      // An Other with nowhere to write tells the Society that a person exists
      // and nothing else.
      expect(q.describe, `${q.key} offers "another …" with no describe field`).toBeDefined();
      expect(q.options.map((o) => o.value)).toContain(q.describe!.shownFor);
    },
  );

  it("has no duplicate option values within a question", () => {
    for (const q of EQUALITY_QUESTIONS) {
      const values = q.options.map((o) => o.value);
      expect(new Set(values).size, `${q.key} has a repeated option value`).toBe(values.length);
    }
  });
});
