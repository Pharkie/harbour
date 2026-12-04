import { describe, expect, it } from "vitest";

import { decodeXmlText, findAll, parseJats, parseXml, textOf, usableKeywords, usablePages } from "../../src/lib/jats.js";

// Reading JATS, tested against real JATS.
//
// 🛑 THE FIXTURE BELOW IS COPIED VERBATIM out of a production galley —
// `journal/<id>/jats.xml` for "Eschatology and Existential Psychotherapy", Vol.
// 37 No. 2 — including its line breaks and its Ü. It is not XML written to match
// the parser. That distinction is the whole point: a parser and a fixture from
// the same head prove only that they agree with each other.
//
// The wider check is scripts/dev/check-jats.ts, which parses all 1,422 real
// galleys and fails if any yields no title or no author.

const REAL_JATS = `<?xml version='1.0' encoding='utf-8'?>
<article article-type="research-article" xml:lang="en" dtd-version="1.3">
<front>
<journal-meta>
<journal-id journal-id-type="issn">1752-5616</journal-id>
<journal-title-group>
<journal-title>Existential Analysis</journal-title>
</journal-title-group>
<issn pub-type="ppub">1752-5616</issn>
<publisher>
<publisher-name>Example Society</publisher-name>
</publisher>
</journal-meta>
<article-meta>
<article-id pub-id-type="publisher-id">9822</article-id>
<article-id pub-id-type="doi">10.5555/1xaqm393</article-id>
<title-group>
<article-title>Eschatology and Existential Psychotherapy: An inquiry into the Überwelt</article-title>
</title-group>
<contrib-group>
<contrib contrib-type="author">
<contrib-id contrib-id-type="orcid">https://orcid.org/0000-0003-4246-3153</contrib-id>
<name>
<surname>Rédei</surname>
<given-names>Anna C.</given-names>
</name>
</contrib>
</contrib-group>
<pub-date date-type="pub" publication-format="print" iso-8601-date="2026-07-01">
<month>07</month>
<year>2026</year>
</pub-date>
<volume>37</volume>
<issue>2</issue>
<fpage>259</fpage>
<lpage>273</lpage>
<abstract>
<p>In this paper I will explore whether Christian eschatology can enrich existential psychotherapy. Notions as hope, death and Überwelt are at the centre of the inquiry.</p>
</abstract>
<kwd-group kwd-group-type="author">
<kwd>Existential psychotherapy</kwd>
<kwd>eschatology</kwd>
</kwd-group>
</article-meta>
</front>
<body>
<sec>
<title>Introduction</title>
<p>Doorne writes that the fourth dimension, or <italic>Überwelt</italic>, is not only about religion.</p>
</sec>
</body>
<back>
<ref-list>
<ref id="ref1">
<mixed-citation>Clay, J. (1996). RD Laing: A Divided Self. London: Hodder and Stoughton.</mixed-citation>
</ref>
<ref id="ref2">
<mixed-citation>Lomas, P. (1999). Doing Good? O.U.P.</mixed-citation>
<pub-id pub-id-type="doi">10.1093/oso/9780192632876.001.0001</pub-id>
</ref>
</ref-list>
</back>
</article>`;

describe("parseXml", () => {
  it("reads elements, attributes and text", () => {
    const doc = parseXml("<a x='1'><b>hello</b><c y=\"2\"/></a>");
    const a = findAll(doc, "a")[0]!;
    expect(a.attrs.x).toBe("1");
    expect(textOf(findAll(doc, "b")[0]!)).toBe("hello");
    // A self-closing tag must not swallow its siblings — the classic tokeniser bug.
    expect(findAll(doc, "c")[0]!.attrs.y).toBe("2");
    expect(findAll(doc, "c")[0]!.children).toHaveLength(0);
  });

  it("keeps CDATA verbatim and does not decode entities inside it", () => {
    const doc = parseXml("<a><![CDATA[<not a tag> & raw]]></a>");
    expect(textOf(findAll(doc, "a")[0]!)).toBe("<not a tag> & raw");
  });

  it("survives a stray closing tag rather than losing the document", () => {
    // Refusing a whole issue over one malformed element is the wrong trade when
    // the alternative is importing the other twenty-one articles.
    const doc = parseXml("<a><b>one</b></zzz><c>two</c></a>");
    expect(findAll(doc, "c").map((n) => textOf(n))).toEqual(["two"]);
  });

  it("flattens inline markup instead of dropping it", () => {
    // Dropping <italic> would run "the Überwelt, is" into "the , is".
    const doc = parseXml("<p>the <italic>Überwelt</italic>, is</p>");
    expect(textOf(findAll(doc, "p")[0]!)).toBe("the Überwelt, is");
  });
});

describe("decodeXmlText", () => {
  it("decodes the five XML entities and numeric references", () => {
    expect(decodeXmlText("Doorne &amp; Arnold-Baker")).toBe("Doorne & Arnold-Baker");
    expect(decodeXmlText("&#x2014; and &#8212;")).toBe("— and —");
    expect(decodeXmlText("&lt;p&gt; &quot;x&quot; &apos;y&apos;")).toBe('<p> "x" \'y\'');
  });

  it("leaves an unknown named entity alone rather than deleting it", () => {
    // "&eacute;" is more use to a human than "".
    expect(decodeXmlText("R&eacute;dei")).toBe("R&eacute;dei");
  });
});

describe("parseJats, against a real galley", () => {
  const a = parseJats(REAL_JATS);

  it("reads the identifiers", () => {
    expect(a.doi).toBe("10.5555/1xaqm393");
    // The OJS submission id the pipeline preserved. Provenance, not identity.
    expect(a.publisherId).toBe("9822");
  });

  it("keeps the title's accents exactly as published", () => {
    expect(a.title).toBe("Eschatology and Existential Psychotherapy: An inquiry into the Überwelt");
  });

  it("reads the byline with its ORCID iD", () => {
    expect(a.authors).toEqual([
      { name: "Anna C. Rédei", given: "Anna C.", surname: "Rédei", orcid: "https://orcid.org/0000-0003-4246-3153", affiliation: null },
    ]);
  });

  it("drops an ORCID iD whose check character is wrong rather than storing it", () => {
    const bad = parseJats(REAL_JATS.replace("0000-0003-4246-3153", "0000-0003-4246-3154"));
    expect(bad.authors[0]!.orcid).toBeNull();
  });

  it("reads volume, issue and the publication date from the machine-readable attribute", () => {
    expect(a.volume).toBe(37);
    expect(a.issue).toBe(2);
    expect(a.publishedAt).toBe("2026-07-01");
  });

  it("reads the page range and the keywords", () => {
    // Spot-checked against the printed artefact, not just the XML: this PDF's
    // own page footers read 259 on the first page and 273 on the last.
    expect([a.firstPage, a.lastPage]).toEqual([259, 273]);
    expect(a.keywords).toEqual(["Existential psychotherapy", "eschatology"]);
    expect(usableKeywords(a.keywords)).toEqual(["Existential psychotherapy", "eschatology"]);
  });

  it("reads the reference list, with the matched DOIs", () => {
    expect(a.references).toHaveLength(2);
    expect(a.references[0]).toEqual({ position: 0, raw: "Clay, J. (1996). RD Laing: A Divided Self. London: Hodder and Stoughton.", doi: null });
    expect(a.references[1]!.doi).toBe("10.1093/oso/9780192632876.001.0001");
  });

  it("reads the abstract and the language", () => {
    expect(a.abstract).toContain("Christian eschatology can enrich existential psychotherapy");
    expect(a.language).toBe("en");
  });
});

describe("parseJats on the shapes other producers use", () => {
  it("falls back to <string-name> when the name was never split", () => {
    const x = parseJats(`<article><front><article-meta><title-group><article-title>T</article-title></title-group>
      <contrib-group><contrib contrib-type="author"><string-name>Edda van Doorne</string-name></contrib></contrib-group>
      </article-meta></front></article>`);
    expect(x.authors[0]!.name).toBe("Edda van Doorne");
  });

  it("ignores a contributor who is not an author", () => {
    // An editor or translator must not land on the byline.
    const x = parseJats(`<article><front><article-meta><title-group><article-title>T</article-title></title-group>
      <contrib-group>
        <contrib contrib-type="author"><name><surname>Real</surname><given-names>A</given-names></name></contrib>
        <contrib contrib-type="editor"><name><surname>Editor</surname><given-names>B</given-names></name></contrib>
      </contrib-group></article-meta></front></article>`);
    expect(x.authors.map((c) => c.surname)).toEqual(["Real"]);
  });

  it("builds a date from year/month/day when there is no iso-8601-date attribute", () => {
    const x = parseJats(`<article><front><article-meta><title-group><article-title>T</article-title></title-group>
      <pub-date date-type="pub"><year>1990</year><month>7</month></pub-date></article-meta></front></article>`);
    expect(x.publishedAt).toBe("1990-07-01");
  });

  it("flattens <element-citation> rather than losing the reference", () => {
    const x = parseJats(`<article><back><ref-list><ref><element-citation publication-type="journal">
      <person-group><name><surname>Yalom</surname><given-names>I</given-names></name></person-group>
      <source>Existential Psychotherapy</source><year>1980</year></element-citation></ref></ref-list></back></article>`);
    expect(x.references[0]!.raw).toBe("Yalom I Existential Psychotherapy 1980");
  });

  it("removes exactly the quote pair a quotes-added pass put round a title, and no other quote", () => {
    const x = parseJats(`<article><back><ref-list>
      <ref><mixed-citation publication-type="journal" specific-use="quotes-added">Kvale, S. (<year>1994</year>). ‘<article-title>Ten standard objections</article-title>’. <source>Journal of Phenomenological Psychology</source>, <volume>25</volume>.</mixed-citation></ref>
      <ref><mixed-citation publication-type="journal">Kvale, S. (<year>1994</year>). ‘<article-title>Ten standard objections</article-title>’. <source>JPP</source>.</mixed-citation></ref>
      <ref><mixed-citation publication-type="chapter" specific-use="quotes-added">Ho, “<chapter-title>Being</chapter-title>”, in <source>Book</source>.</mixed-citation></ref>
      </ref-list></back></article>`);
    expect(x.references[0]!.raw).toBe("Kvale, S. (1994). Ten standard objections. Journal of Phenomenological Psychology, 25.");
    // Not tagged: the quotes are the author's and stay.
    expect(x.references[1]!.raw).toBe("Kvale, S. (1994). ‘Ten standard objections’. JPP.");
    // Tagged, but the pair round the title is not the one the pass adds: left alone.
    expect(x.references[2]!.raw).toBe("Ho, “Being”, in Book.");
  });

  it("reads every <ref-list>, not just the first (an empty list, then a titled one)", () => {
    const x = parseJats(`<article><back><ref-list/><ref-list><title>References</title>
      <ref><mixed-citation>One</mixed-citation></ref><ref><mixed-citation>Two</mixed-citation></ref></ref-list>
      <ref-list><title>Further reading</title><ref><mixed-citation>Three</mixed-citation></ref></ref-list></back></article>`);
    expect(x.references.map((r) => [r.position, r.raw])).toEqual([[0, "One"], [1, "Two"], [2, "Three"]]);
  });

  it("counts a ref-list nested in another once", () => {
    const x = parseJats(`<article><back><ref-list><title>All</title><ref><mixed-citation>One</mixed-citation></ref>
      <ref-list><title>More</title><ref><mixed-citation>Two</mixed-citation></ref></ref-list>
      <ref><mixed-citation>Three</mixed-citation></ref></ref-list></back></article>`);
    expect(x.references.map((r) => r.raw)).toEqual(["One", "Two", "Three"]);
  });
});

describe("usablePages", () => {
  // 🛑 Every rejected case below is a REAL range from the production corpus:
  // of 1,422 JATS files, 1,412 assert a plausible range and
  // ten do not — six say the article starts on page 0 (five editorials and one
  // article, all early scanned volumes) and four give a last page before the
  // first (168→22, 83→74, 11→2, 14→2). They come from the page-offset mapping
  // used on scans, not from the typesetting.
  it("keeps a real range", () => {
    expect(usablePages(259, 273)).toEqual({ firstPage: 259, lastPage: 273 });
    expect(usablePages(1, 1)).toEqual({ firstPage: 1, lastPage: 1 });
    expect(usablePages(445, null)).toEqual({ firstPage: 445, lastPage: null });
  });

  it("refuses page 0 outright — there is no page 0 in print", () => {
    expect(usablePages(0, 1)).toEqual({ firstPage: null, lastPage: null });
    expect(usablePages(0, 12)).toEqual({ firstPage: null, lastPage: null });
  });

  it("keeps the first page but drops a last page that precedes it", () => {
    // "All the lonely people…" records 168–22. The 168 is likely right and the
    // 22 certainly is not, so half the fact survives rather than none of it.
    expect(usablePages(168, 22)).toEqual({ firstPage: 168, lastPage: null });
    expect(usablePages(83, 74)).toEqual({ firstPage: 83, lastPage: null });
  });

  it("treats a missing or nonsense first page as unknown", () => {
    expect(usablePages(null, 273)).toEqual({ firstPage: null, lastPage: null });
    expect(usablePages(Number.NaN, 10)).toEqual({ firstPage: null, lastPage: null });
    expect(usablePages(-5, 10)).toEqual({ firstPage: null, lastPage: null });
  });
});

describe("usableKeywords", () => {
  it("keeps the list in printed order, as the file spells it", () => {
    // Real: the corpus carries trailing full stops and mixed case, and the
    // database agrees with the galley rather than tidying it.
    expect(usableKeywords(["Self", "Heidegger", "psychotherapy", "phenomenology."])).toEqual(["Self", "Heidegger", "psychotherapy", "phenomenology."]);
  });

  it("is null, never an empty array, when the JATS lists none", () => {
    expect(usableKeywords([])).toBeNull();
    expect(usableKeywords(["", "  "])).toBeNull();
  });

  it("drops a repeat, ignoring case, keeping the first spelling", () => {
    expect(usableKeywords(["Heidegger", " heidegger ", "Boss"])).toEqual(["Heidegger", "Boss"]);
  });
});
