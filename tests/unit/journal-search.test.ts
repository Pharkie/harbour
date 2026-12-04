import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { authorList } from "../../src/services/journal.js";
import { authorHaystack, HEADLINE_OPTIONS, HL_START, HL_STOP, matchesAuthor, splitHighlights } from "../../src/lib/journal-search.js";

// The pure half of the archive search. The MATCHING half is Postgres's — phrase,
// AND and stemming semantics are proved against a real database in
// tests/integration/journal-search.integration.test.ts, because a reimplementation
// of them here would only be testing itself. What is pinned in this file is
// everything the service does around that: which author strings match, how a
// snippet is carried to the page, and that the query entry point is still the one
// with those semantics.

describe("author matching", () => {
  // 🛑 EVERY ONE OF THESE IS THE STRING A READER CAN SEE. The archive prints
  // "Bellini, M." and stores "Marco Bellini", so copying the byline off the
  // screen — the most natural search anyone performs — has to find the author.
  const hay = authorHaystack(["Marco Bellini"], authorList(["Marco Bellini"]));

  it("matches the stored name", () => {
    expect(matchesAuthor(hay, "Marco Bellini")).toBe(true);
  });

  it("matches the surname alone", () => {
    expect(matchesAuthor(hay, "Bellini")).toBe(true);
  });

  it("matches the byline the page prints", () => {
    expect(hay).toContain("bellini, m.");
    expect(matchesAuthor(hay, "Bellini, M.")).toBe(true);
  });

  it("matches a multi-word surname, stored and printed", () => {
    const vd = authorHaystack(["Marta van Halen"], authorList(["Marta van Halen"]));
    expect(matchesAuthor(vd, "van Halen")).toBe(true);
    expect(matchesAuthor(vd, "van Halen, M.")).toBe(true);
  });

  it("covers every author, not just the first", () => {
    const names = ["Olumide Adesina", "Jay Bardwell"];
    const both = authorHaystack(names, authorList(names));
    expect(matchesAuthor(both, "Bardwell, J.")).toBe(true);
  });

  it("is case- and whitespace-insensitive", () => {
    expect(matchesAuthor(hay, "  BELLINI  ")).toBe(true);
  });

  it("does not match on an empty query", () => {
    expect(matchesAuthor(hay, "")).toBe(false);
    expect(matchesAuthor(hay, "   ")).toBe(false);
  });
});

describe("snippet highlighting", () => {
  it("returns one plain part when nothing matched", () => {
    expect(splitHighlights("a quiet sentence")).toEqual([{ text: "a quiet sentence", hit: false }]);
  });

  it("splits a marked run out of its surroundings", () => {
    expect(splitHighlights(`stage theories — ${HL_START}Bowlby${HL_STOP}, Worden`)).toEqual([
      { text: "stage theories — ", hit: false },
      { text: "Bowlby", hit: true },
      { text: ", Worden", hit: false },
    ]);
  });

  it("handles several matches in one extract", () => {
    const parts = splitHighlights(`${HL_START}grief${HL_STOP} and ${HL_START}attention${HL_STOP}`);
    expect(parts.filter((p) => p.hit).map((p) => p.text)).toEqual(["grief", "attention"]);
  });

  // A half-marked string means something upstream went wrong; the page must get
  // readable text out of it either way, and never a stray control character.
  it("drops an unpaired sentinel rather than trusting it", () => {
    const parts = splitHighlights(`opening ${HL_START}unterminated`);
    expect(parts.map((p) => p.text).join("")).toBe("opening unterminated");
    expect(parts.some((p) => p.hit)).toBe(false);
  });

  it("emits no empty parts", () => {
    const parts = splitHighlights(`${HL_START}whole${HL_STOP}`);
    expect(parts).toEqual([{ text: "whole", hit: true }]);
  });

  // The delimiters must be things Postgres will hand back and no article can
  // contain — that is what lets the page render <mark> as an element instead of
  // pushing a database string through set:html.
  it("delimits with characters no article can contain", () => {
    expect(HL_START).toBe(String.fromCharCode(0xe000));
    expect(HL_STOP).toBe(String.fromCharCode(0xe001));
    expect(HEADLINE_OPTIONS).toContain(`StartSel="${HL_START}"`);
    expect(HEADLINE_OPTIONS).toContain(`StopSel="${HL_STOP}"`);
    expect(HEADLINE_OPTIONS).toContain("MaxFragments=1");
  });
});

describe("the query entry point", () => {
  const service = readFileSync(join(import.meta.dirname, "../../src/services/journal.ts"), "utf8");

  // 🛑 websearch_to_tsquery IS THE FEATURE, not an implementation detail.
  // plainto_tsquery drops phrase support silently — "existential analysis" would
  // stop meaning a phrase and start meaning two loose words — and to_tsquery
  // raises a syntax error on ordinary punctuation typed into a public box.
  // Swapping either in would leave every test but this one green.
  it("builds the query with websearch_to_tsquery", () => {
    expect(service).toContain("websearch_to_tsquery('english',");
    // Any OTHER *_to_tsquery, or a bare one. The lookbehind is what makes this
    // an assertion rather than a tautology: "websearch_to_tsquery" contains
    // "to_tsquery" as a substring, so a plain `not.toContain` fails on the
    // correct code.
    expect(service).not.toMatch(/(?<!websearch_)(?:plainto_|phraseto_)?to_tsquery\(/);
  });

  it("ranks with ts_rank_cd over the weighted vector", () => {
    expect(service).toContain("ts_rank_cd(");
  });

  // Article text is ~31 MB per request if the population loader ever selects
  // it. Matching belongs in Postgres.
  it("never loads body_html into the search population", () => {
    const loader = service.slice(service.indexOf("async function loadArticlePopulation"), service.indexOf("async function fullTextRanks"));
    expect(loader).not.toContain("bodyHtml");
  });
});
