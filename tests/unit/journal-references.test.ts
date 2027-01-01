import { describe, expect, it } from "vitest";

import { checkCitationFields, crossrefParts, cutsANumber, markupFor, renderReference, sliceCodePoints, stripCheck } from "../../src/lib/journal-references.js";

const RAW = "Kvale, S. (1994). Ten standard objections. London: Sage.";
const f = (field: string, value: string, extra: object = {}) => {
  const i = RAW.indexOf(value);
  return { field, spanStart: i, spanEnd: i + value.length, value, source: "parser", ...extra };
};

describe("checkCitationFields", () => {
  it("accepts values that equal the text at their span", () => {
    expect(checkCitationFields(RAW, [f("year", "1994"), f("place", "London"), f("publisher", "Sage")], { kind: "book", source: "parser", confidence: 1 })).toEqual([]);
  });

  it("refuses a value that is not the text at its span", () => {
    const bad = { ...f("year", "1994"), value: "1995" };
    expect(checkCitationFields(RAW, [bad])[0]).toMatch(/not the text at its span/);
  });

  it("refuses a span outside the text or empty", () => {
    expect(checkCitationFields(RAW, [{ field: "year", spanStart: 50, spanEnd: 99, value: "x", source: "parser" }])[0]).toMatch(/not inside/);
    expect(checkCitationFields(RAW, [{ field: "year", spanStart: 5, spanEnd: 5, value: "", source: "parser" }])[0]).toMatch(/not inside/);
  });

  it("counts spans in code points, so a character outside the BMP does not shift them", () => {
    const raw = "Ångström, K. 😀 (2001). Light.";
    const points = Array.from(raw);
    const start = points.indexOf("2");
    expect(checkCitationFields(raw, [{ field: "year", spanStart: start, spanEnd: start + 4, value: "2001", source: "parser" }])).toEqual([]);
    // The UTF-16 offset of the same year is one higher: that is a different span, and fails.
    const utf16 = raw.indexOf("2001");
    expect(utf16).toBe(start + 1);
    expect(checkCitationFields(raw, [{ field: "year", spanStart: utf16, spanEnd: utf16 + 4, value: "2001", source: "parser" }])[0]).toMatch(/not the text at its span/);
    // A span covering the emoji itself holds the whole character.
    const e = points.indexOf("😀");
    expect(checkCitationFields(raw, [{ field: "other" as string, spanStart: e, spanEnd: e + 1, value: "😀", source: "parser" }])[0]).toMatch(/not a known field/);
    expect(sliceCodePoints(raw, e, e + 1)).toBe("😀");
  });

  it("refuses unknown vocabulary: field, source, kind", () => {
    expect(checkCitationFields(RAW, [f("colour", "1994")])[0]).toMatch(/not a known field/);
    expect(checkCitationFields(RAW, [f("year", "1994", { source: "robot" })])[0]).toMatch(/not a known source/);
    expect(checkCitationFields(RAW, [], { kind: "pamphlet" })[0]).toMatch(/not a known kind/);
  });

  it("refuses a repeat of the same field and ordinal, and a confidence outside 0 to 1", () => {
    expect(checkCitationFields(RAW, [f("year", "1994"), f("year", "1994")])[0]).toMatch(/given twice/);
    expect(checkCitationFields(RAW, [f("year", "1994", { confidence: 2 })])[0]).toMatch(/confidence/);
  });
});

describe("markupFor", () => {
  it("italicises the title of a whole work", () => {
    for (const k of ["book", "edited_book", "thesis", "report", "web_page", "film", "unpublished"]) expect(markupFor(k)).toEqual({ italic: "title", quoted: null });
  });
  it("quotes the title of a part and italicises its container", () => {
    for (const k of ["chapter", "article", "magazine_article", "other"]) expect(markupFor(k)).toEqual({ italic: "container", quoted: "title" });
  });
  it("quotes a conference paper's title and leaves the conference plain", () => {
    expect(markupFor("conference_paper")).toEqual({ italic: null, quoted: "title" });
  });
  it("adds nothing for unclassified", () => {
    expect(markupFor(null)).toEqual({ italic: null, quoted: null });
  });
});

describe("renderReference", () => {
  const spanOf = (raw: string, field: string, v: string, from = 0) => {
    const i = Array.from(raw.slice(0, raw.indexOf(v, from))).length;
    return { field, spanStart: i, spanEnd: i + Array.from(v).length, value: v };
  };

  it("italicises a whole work's title and adds no quotes", () => {
    const raw = "Rowe, D. (1980). Tides and Harbours. Leeds: Quay Press.";
    const r = renderReference(raw, { kind: "book", placed: true, fields: [spanOf(raw, "title", "Tides and Harbours")] });
    expect(r.html).toBe("Rowe, D. (1980). <cite>Tides and Harbours</cite>. Leeds: Quay Press.");
    expect(r.plain).toBe(raw);
    expect(r.addedQuotes).toEqual([]);
    expect(stripCheck(raw, r)).toBe(true);
  });

  it("italicises each title of a whole work that has two", () => {
    const raw = "Holm, E. (1989). On the Trimming of Lamps. (Originally published as Vom Putzen der Lampen, 1912).";
    const fields = [spanOf(raw, "title", "On the Trimming of Lamps"), { ...spanOf(raw, "title", "Vom Putzen der Lampen"), ordinal: 1 }];
    const r = renderReference(raw, { kind: "book", placed: true, fields });
    expect(r.html).toContain("<cite>On the Trimming of Lamps</cite>. (Originally published as <cite>Vom Putzen der Lampen</cite>, 1912)");
    expect(stripCheck(raw, r)).toBe(true);
  });

  it("quotes an article's title and italicises its journal", () => {
    const raw = "Kvale, S. (1994). Ten standard objections. Journal of Phenomenological Psychology, 25(2): 147-73.";
    const r = renderReference(raw, {
      kind: "article",
      placed: true,
      fields: [spanOf(raw, "title", "Ten standard objections"), spanOf(raw, "container", "Journal of Phenomenological Psychology")],
    });
    expect(r.html).toBe("Kvale, S. (1994). ‘Ten standard objections’. <cite>Journal of Phenomenological Psychology</cite>, 25(2): 147-73.");
    expect(r.plain).toBe("Kvale, S. (1994). ‘Ten standard objections’. Journal of Phenomenological Psychology, 25(2): 147-73.");
    expect(r.addedQuotes).toHaveLength(2);
    expect(stripCheck(raw, r)).toBe(true);
  });

  it("adds no quotes where the text already has them on both sides", () => {
    const raw = "Ho, A. (2001). “Being here”. In Dwelling. London: Sage.";
    const r = renderReference(raw, { kind: "chapter", placed: true, fields: [spanOf(raw, "title", "Being here"), spanOf(raw, "container", "Dwelling")] });
    expect(r.html).toBe("Ho, A. (2001). “Being here”. In <cite>Dwelling</cite>. London: Sage.");
    expect(r.addedQuotes).toEqual([]);
    expect(stripCheck(raw, r)).toBe(true);
  });

  it("renders a reference that is not placed as its escaped raw text", () => {
    const raw = "Smith <J> & Co. (1999). A 'title'. Press.";
    const fields = [spanOf(raw, "title", "A 'title'")];
    for (const ref of [{ kind: "book", placed: false, fields }, { kind: "book", placed: null, fields }, { kind: null, placed: true, fields }, { kind: "book", placed: true, fields: [] }]) {
      const r = renderReference(raw, ref);
      expect(r.html).toBe("Smith &lt;J&gt; &amp; Co. (1999). A &#39;title&#39;. Press.");
      expect(r.marked).toBe(false);
      expect(stripCheck(raw, r)).toBe(true);
    }
  });

  it("escapes the text inside the markup and falls back when a span is not the text it names", () => {
    const raw = "A & B (2000). Less < more. Press.";
    const r = renderReference(raw, { kind: "book", placed: true, fields: [spanOf(raw, "title", "Less < more")] });
    expect(r.html).toBe("A &amp; B (2000). <cite>Less &lt; more</cite>. Press.");
    expect(stripCheck(raw, r)).toBe(true);
    const bad = renderReference(raw, { kind: "book", placed: true, fields: [{ field: "title", spanStart: 0, spanEnd: 4, value: "nope" }] });
    expect(bad.marked).toBe(false);
    expect(bad.html).toBe("A &amp; B (2000). Less &lt; more. Press.");
  });

  it("counts spans in code points after a character outside the BMP", () => {
    const raw = "😀 Ångström, K. (2001). Light and shade. Press.";
    const r = renderReference(raw, { kind: "book", placed: true, fields: [spanOf(raw, "title", "Light and shade")] });
    expect(r.html).toBe("😀 Ångström, K. (2001). <cite>Light and shade</cite>. Press.");
    expect(stripCheck(raw, r)).toBe(true);
  });

  it("falls back when the title and container overlap", () => {
    const raw = "X (2000). Mind and body. Press.";
    const r = renderReference(raw, { kind: "chapter", placed: true, fields: [spanOf(raw, "title", "Mind and body"), spanOf(raw, "container", "and body")] });
    expect(r.marked).toBe(false);
  });

  const shown = (raw: string, kind: string, spans: [string, number, string][]) => {
    const r = renderReference(raw, { kind, placed: true, fields: spans.map(([field, ordinal, v]) => ({ ...spanOf(raw, field, v), ordinal })) });
    expect(stripCheck(raw, r)).toBe(true);
    return r.html;
  };

  it("styles every title and every container a part has", () => {
    expect(shown("Wal, O. (2006). Wzrost [Growth]. In Ogrody [Gardens]. Tarn.", "chapter", [["title", 0, "Wzrost"], ["title", 1, "Growth"], ["container", 0, "Ogrody"], ["container", 1, "Gardens"]])).toBe(
      "Wal, O. (2006). ‘Wzrost’ [‘Growth’]. In <cite>Ogrody</cite> [<cite>Gardens</cite>]. Tarn.",
    );
  });

  it("italicises a book named inside a quoted title, its quote mark outside where both end together", () => {
    expect(shown("Vale, D. (2001). On Tides and Weather. Harbour Studies, 7: 19.", "article", [["title", 0, "On Tides and Weather"], ["container", 0, "Harbour Studies"], ["container", 1, "Tides and Weather"]])).toBe(
      "Vale, D. (2001). ‘On <cite>Tides and Weather</cite>’. <cite>Harbour Studies</cite>, 7: 19.",
    );
  });

  it("leaves a conference's name plain, but not a book named in the paper's title", () => {
    expect(shown("Marsh, P. (1993). Reading Salt and Rope. Pilots’ Conference, Tarn.", "conference_paper", [["title", 0, "Reading Salt and Rope"], ["container", 0, "Pilots’ Conference"], ["container", 1, "Salt and Rope"]])).toBe(
      "Marsh, P. (1993). ‘Reading <cite>Salt and Rope</cite>’. Pilots’ Conference, Tarn.",
    );
  });

  it("adds a quote mark only on the side that has none, and sees one typed after the stop", () => {
    expect(shown("Rowe, D. (1992) The ferry at dusk’, FQ 13.", "article", [["title", 0, "The ferry at dusk"]])).toBe("Rowe, D. (1992) ‘The ferry at dusk’, FQ 13.");
    expect(shown("Quill, J. (1990). “What is fog. HR 1.", "article", [["title", 0, "What is fog"]])).toBe("Quill, J. (1990). “What is fog”. HR 1.");
    expect(shown("Moss, T. (2020). ‘Slack water.’ HR 31.", "article", [["title", 0, "Slack water"], ["container", 0, "HR"]])).toBe("Moss, T. (2020). ‘Slack water.’ <cite>HR</cite> 31.");
  });

  it("takes a mark typed a space before the title as its opening mark, but not one that closes the words before it", () => {
    expect(shown('Moss, T. (1946) " Slack water: a study" Harbour Review, 1 pp 5-7', "article", [["title", 0, "Slack water: a study"], ["container", 0, "Harbour Review"]])).toBe(
      "Moss, T. (1946) &quot; Slack water: a study&quot; <cite>Harbour Review</cite>, 1 pp 5-7",
    );
    expect(shown('Moss, T. "Tom" Slack water. Harbour Review.', "article", [["title", 0, "Slack water"]])).toBe("Moss, T. &quot;Tom&quot; ‘Slack water’. Harbour Review.");
  });

  it("italicises an unpublished piece standing alone", () => {
    expect(shown("Moss, T. (1999). Slack water. Unpublished manuscript.", "unpublished", [["title", 0, "Slack water"]])).toBe("Moss, T. (1999). <cite>Slack water</cite>. Unpublished manuscript.");
  });

  it("the strip check fails when a word was changed or a quote was not recorded", () => {
    const raw = "Kvale, S. (1994). Ten standard objections. JPP.";
    const r = renderReference(raw, { kind: "article", placed: true, fields: [spanOf(raw, "title", "Ten standard objections")] });
    expect(stripCheck(raw, r)).toBe(true);
    expect(stripCheck(raw, { ...r, addedQuotes: [] })).toBe(false);
    expect(stripCheck(raw + "!", r)).toBe(false);
    expect(stripCheck(raw, { ...r, html: r.html.replace("standard", "standart"), plain: r.plain.replace("standard", "standart") })).toBe(false);
  });
});

describe("crossrefParts", () => {
  const sp = (field: string, value: string) => ({ field, spanStart: 0, spanEnd: value.length, value });
  it("reads an article's parts, taking the surname and first page", () => {
    expect(crossrefParts("article", [sp("author", "Kvale, S."), sp("year", "1994a"), sp("title", "T"), sp("container", "J"), sp("volume", "25"), sp("issue", "2"), sp("pages", "147-73")])).toEqual({
      journalTitle: "J", articleTitle: "T", author: "Kvale", year: "1994", volume: "25", issue: "2", firstPage: "147",
    });
  });
  it("a whole work gives volume_title from its title; a chapter from its container", () => {
    expect(crossrefParts("book", [sp("title", "B"), sp("author", "S. Kvale")])).toEqual({ volumeTitle: "B", author: "Kvale" });
    expect(crossrefParts("chapter", [sp("title", "C"), sp("container", "Book")])).toEqual({ volumeTitle: "Book", articleTitle: "C" });
  });
  it("states nothing about an entry that is not one work, and never gives a conference as a volume", () => {
    expect(crossrefParts("other", [sp("title", "T"), sp("container", "J"), sp("year", "1994")])).toEqual({});
    expect(crossrefParts("conference_paper", [sp("title", "T"), sp("container", "Annual Conference")])).toEqual({ articleTitle: "T" });
  });
  it("reads only the first title and container: a book named inside the title is not the container", () => {
    expect(crossrefParts("article", [sp("title", "On B"), { ...sp("container", "B"), ordinal: 1 }])).toEqual({ articleTitle: "On B" });
  });
  const author = (value: string, spanStart = 0) => crossrefParts("book", [{ field: "author", spanStart, spanEnd: spanStart + value.length, value }]).author;
  it.each([
    ["Rowe, D.", "Rowe"], ["D. Rowe", "Rowe"], ["Rowe, Dora E.", "Rowe"], ["Rowe E.", "Rowe"], ["Rowe W G", "Rowe"], ["Rowe WG", "Rowe"], ["Rowe J.-P.", "Rowe"], ["Rowe J-P.", "Rowe"],
    ["Rowe. E.", "Rowe"], ["Rowe B. and Vale A. N.", "Rowe"], ["Rowe E. C.,", "Rowe"], ["Rowe E., Vale A.", "Rowe"], ["Rowe E. et al.", "Rowe"], ["Rowe et al.", "Rowe"], ["Rowe Jr, D.", "Rowe"],
    // a prefix before the surname is part of it; one after the initials or the surname is not
    ["van Dale-Rowe E.", "van Dale-Rowe"], ["van den Dale, E.", "van den Dale"], ["du Dale", "du Dale"], ["van den Dale", "van den Dale"], ["J. de Dale", "de Dale"],
    ["Dale-Rowe E. van", "Dale-Rowe"], ["Dale E. von", "Dale"], ["Dale, E. van", "Dale"], ["Dale van, E.", "Dale"],
  ])("gives %s's surname as %s", (typed, want) => expect(author(typed)).toBe(want));
  it.each([
    // an organisation, or one word that may be anything
    "Harbour Pilots Association", "Harbour Pilots Association (HPA)", "Department of Harbours", "Harbour DOI", "The UK", "HPA", "HPA.", "Tidebook", "Rowe",
    "Committee for Harbours,", "Harbour Law. 'Rules of the quay, second part'",
    // no surname in it
    "E. C.", "E.", "Dora Rowe", "Rowe [Vale], D.",
  ])("sends nothing for %s", (typed) => expect(author(typed)).toBeUndefined());
  it("sends nothing for a field that starts after another word: a forename, or the second author", () => {
    expect(author("Adrian C.", 6)).toBeUndefined();
    expect(author("Vale, D.", 9)).toBeUndefined();
  });
});

describe("cutsANumber", () => {
  const raw = "Harbour Review, 28(1): 118-40.";
  const at = (field: string, value: string, from: number) => ({ field, spanStart: from, spanEnd: from + value.length, value });
  it("is true of a number field that starts or ends inside a longer number, and of no other field", () => {
    expect(cutsANumber(raw, at("volume", "28", 16))).toBe(false);
    expect(cutsANumber(raw, at("volume", "8", 17))).toBe(true);
    expect(cutsANumber(raw, at("volume", "2", 16))).toBe(true);
    expect(cutsANumber(raw, at("pages", "118-40", 23))).toBe(false);
    expect(cutsANumber(raw, at("pages", "18-40", 24))).toBe(true);
    expect(cutsANumber(raw, at("title", "8", 17))).toBe(false);
  });
});

describe("styled capitals", () => {
  const raw = "Vale, R. (2001) Walking the long river. Marwick: Lamp Press.";
  const title = { field: "title", spanStart: 16, spanEnd: 38, value: "Walking the long river" };

  it("shows a title's styled capitals, on the page and in the plain form, and nothing else changes", () => {
    const got = renderReference(raw, { kind: "book", placed: true, fields: [{ ...title, styled: "Walking the Long River" }] });
    expect(got.html).toContain("<cite>Walking the Long River</cite>");
    expect(got.plain).toBe("Vale, R. (2001) Walking the Long River. Marwick: Lamp Press.");
    expect(stripCheck(raw, got)).toBe(true);
    expect(crossrefParts("book", [{ ...title, styled: "Walking the Long River" }]).volumeTitle).toBe("Walking the Long River");
  });

  it("ignores, and refuses on write, a styled title that changes more than capitals", () => {
    const fields = [{ ...title, styled: "Walking the Long Rivet" }];
    expect(renderReference(raw, { kind: "book", placed: true, fields }).plain).toBe(raw);
    expect(checkCitationFields(raw, [{ ...fields[0]!, source: "parser" }])).toHaveLength(1);
  });

  it("applies capitals to a quoted title whose quote marks were typed, where no markup is added", () => {
    const typed = "Vale, R. (2001) ‘Walking The River’.";
    const got = renderReference(typed, { kind: "article", placed: true, fields: [{ field: "title", spanStart: 17, spanEnd: 34, value: "Walking The River", styled: "Walking the river" }] });
    expect(got.html).toBe("Vale, R. (2001) ‘Walking the river’.");
    expect(got.marked).toBe(true);
  });
});
