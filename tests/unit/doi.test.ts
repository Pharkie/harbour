import { describe, expect, it } from "vitest";

import { buildCrossrefDeposit, buildIssueCrossrefDeposit, crossrefTimestamp, doiSuffix, fullDoi, issueDoiSuffix } from "../../src/services/doi.js";

describe("doiSuffix", () => {
  it("formats ea.{vol}.{num}.{seq3}", () => {
    expect(doiSuffix(36, 2, 1)).toBe("ea.36.2.001");
    expect(doiSuffix(36, 2, 12)).toBe("ea.36.2.012");
    expect(doiSuffix(null, null, 5)).toBe("ea.0.0.005");
  });
});

describe("fullDoi", () => {
  it("joins prefix/suffix", () => {
    expect(fullDoi("10.5555", "ea.36.2.001")).toBe("10.5555/ea.36.2.001");
  });
});

describe("issueDoiSuffix", () => {
  it("formats ea.{vol}.{num} with no per-article sequence", () => {
    expect(issueDoiSuffix(36, 2)).toBe("ea.36.2");
    expect(issueDoiSuffix(null, null)).toBe("ea.0.0");
  });
});

describe("buildIssueCrossrefDeposit (the issue's own DOI)", () => {
  const out = buildIssueCrossrefDeposit({
    doi: "10.5555/ea.36.2",
    title: "Existential perspectives on time",
    year: 2026,
    volume: 36,
    number: 2,
    slug: "vol-36-no-2",
    issn: "2752-394X",
    batchId: "bi1",
    timestamp: "200",
  });

  it("registers a journal_issue (not a journal_article) with the issue DOI + resource", () => {
    expect(out).toContain("<journal_issue>");
    expect(out).not.toContain("<journal_article");
    expect(out).toContain("<doi>10.5555/ea.36.2</doi>");
    expect(out).toContain("/journal/issues/vol-36-no-2</resource>");
  });

  it("carries the issue title, volume/number, and ISSN", () => {
    expect(out).toContain("<title>Existential perspectives on time</title>");
    expect(out).toContain("<volume>36</volume>");
    expect(out).toContain("<issue>2</issue>");
    expect(out).toContain("2752-394X");
  });

  // crossref4.4.2.xsd's journal_issue is a sequence: contributors?, titles?,
  // publication_date+, journal_volume?, issue?, special_numbering?,
  // archive_locations?, doi_data?. Out of order, the batch is refused.
  it("puts journal_issue's children in the schema's order, with doi_data inside it", () => {
    const at = (s: string) => out.indexOf(s);
    const order = ["<journal_issue>", "<titles>", "<publication_date", "<journal_volume>", "<issue>", "<doi_data>", "</journal_issue>"].map(at);
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  // The cut-over case: an OJS issue keeps the DOI OJS minted, and only its URL
  // moves to Harbour's contents page.
  it("re-deposits an OJS issue's own DOI at Harbour's issue page", () => {
    const xml = buildIssueCrossrefDeposit({ doi: "10.5555/kq7m2p", title: null, year: 2019, volume: 30, number: 1, slug: "vol-30-no-1", batchId: "b", timestamp: "20261002100000000" });
    expect(xml).toContain("<doi_data><doi>10.5555/kq7m2p</doi><resource>");
    expect(xml).toMatch(/<resource>https?:\/\/[^<]+\/journal\/issues\/vol-30-no-1<\/resource>/);
    expect(xml).toContain("<timestamp>20261002100000000</timestamp>");
    expect(xml).not.toContain("<titles>"); // optional, and an empty <title> fails
  });

  // common4.4.2.xsd gives volume and issue a minLength of 1: an empty one fails
  // the batch, so an unknown one is left out (both are optional in journal_issue).
  it("leaves out an unknown volume or number rather than sending it empty", () => {
    const xml = buildIssueCrossrefDeposit({ doi: "10.5555/x", title: null, year: 1990, volume: null, number: null, slug: "s", batchId: "b", timestamp: "1" });
    expect(xml).not.toContain("<journal_volume>");
    expect(xml).not.toContain("<issue>");
    expect(xml).toContain("</publication_date>");
    const volOnly = buildIssueCrossrefDeposit({ doi: "10.5555/x", title: null, year: 1990, volume: 4, number: null, slug: "s", batchId: "b", timestamp: "1" });
    expect(volOnly).toContain("<journal_volume><volume>4</volume></journal_volume>");
    expect(volOnly).not.toContain("<issue>");
  });
});

describe("buildCrossrefDeposit (rich)", () => {
  const out = buildCrossrefDeposit({
    doi: "10.5555/ea.36.2.001",
    title: "The mood of the clinic & other essays",
    abstract: "On Stimmung & the felt atmosphere.",
    authors: [
      { name: "Tobias Fenwick", orcid: "0000-0002-1825-0097" },
      { name: "Marta van Halen" },
    ],
    year: 2026,
    volume: 36,
    number: 2,
    slug: "the-mood-of-the-clinic",
    license: "https://creativecommons.org/licenses/by-nc/4.0/",
    issn: "2752-394X",
    references: [
      { raw: "Leach, R. (2009). When Fog Enters the Harbour Approach. Fernhollow.", doi: "10.5555/9780000000002" },
      { raw: "Sandalwood, E. (2007). Practising Coastal Navigation. Fernhollow." },
    ],
    batchId: "b1",
    timestamp: "123",
  });

  it("includes the DOI + resource (landing) URL", () => {
    expect(out).toContain("<doi>10.5555/ea.36.2.001</doi>");
    expect(out).toContain("/journal/the-mood-of-the-clinic</resource>");
  });

  it("renders authors with sequence, particle surnames, and ORCID", () => {
    expect(out).toContain('sequence="first"');
    expect(out).toContain("<surname>Fenwick</surname>");
    expect(out).toContain("<surname>van Halen</surname>");
    expect(out).toContain("https://orcid.org/0000-0002-1825-0097");
  });

  it("splits a name at its last word, not its first", () => {
    const xml = buildCrossrefDeposit({ doi: "10.5555/x", title: "T", year: 2026, volume: 1, number: 1, slug: "t", batchId: "b", timestamp: "1", authors: [{ name: "Hans W. Dorn" }, { name: "Piet R.S. Vang" }, { name: "Martin Luther King Jr." }] });
    expect(xml).toContain("<given_name>Hans W.</given_name><surname>Dorn</surname>");
    expect(xml).toContain("<given_name>Piet R.S.</given_name><surname>Vang</surname>");
    expect(xml).toContain("<given_name>Martin Luther</given_name><surname>King</surname><suffix>Jr.</suffix>");
  });

  it("carries the abstract, licence, and ISSN", () => {
    expect(out).toContain("<jats:abstract>");
    expect(out).toContain("Stimmung &amp; the felt");
    expect(out).toContain("creativecommons.org/licenses/by-nc/4.0");
    expect(out).toContain("2752-394X");
  });

  it("emits a citation_list that keeps each reference's text beside a matched DOI", () => {
    expect(out).toContain(
      '<citation_list><citation key="ref1"><doi>10.5555/9780000000002</doi>' +
        "<unstructured_citation>Leach, R. (2009). When Fog Enters the Harbour Approach. Fernhollow.</unstructured_citation></citation>" +
        '<citation key="ref2"><unstructured_citation>Sandalwood, E. (2007). Practising Coastal Navigation. Fernhollow.</unstructured_citation></citation></citation_list>',
    );
  });

  it("gives a placed reference Crossref's structured elements and the plain form with its added quotes", () => {
    const raw = "Kvist, S. (1994). Six common complaints. Journal of Navigational Studies, 41(3): 208-31.";
    const span = (field: string, v: string) => {
      const i = raw.indexOf(v);
      return { field, spanStart: i, spanEnd: i + v.length, value: v };
    };
    const xml = buildCrossrefDeposit({
      doi: "10.5555/x", title: "T", year: 2026, volume: 1, number: 1, slug: "t", batchId: "b", timestamp: "1", authors: [{ name: "A B" }],
      references: [
        {
          raw,
          doi: null,
          placed: true,
          plain: "Kvist, S. (1994). ‘Six common complaints’. Journal of Navigational Studies, 41(3): 208-31.",
          kind: "article",
          fields: [span("author", "Kvist, S."), span("year", "1994"), span("title", "Six common complaints"), span("container", "Journal of Navigational Studies"), span("volume", "41"), span("issue", "3"), span("pages", "208-31")],
        },
        { raw: "Unplaced, X. (2000). Whatever." },
      ],
    });
    expect(xml).toContain(
      '<citation key="ref1"><journal_title>Journal of Navigational Studies</journal_title><author>Kvist</author><volume>41</volume><issue>3</issue><first_page>208</first_page><cYear>1994</cYear><article_title>Six common complaints</article_title>' +
        "<unstructured_citation>Kvist, S. (1994). ‘Six common complaints’. Journal of Navigational Studies, 41(3): 208-31.</unstructured_citation></citation>",
    );
    expect(xml).toContain('<citation key="ref2"><unstructured_citation>Unplaced, X. (2000). Whatever.</unstructured_citation></citation>');
  });

  it("escapes XML in the title", () => {
    expect(out).toContain("clinic &amp; other");
  });

  it("omits the relations program when there is no reviewed work", () => {
    expect(out).not.toContain("relations.xsd");
  });

  it("carries the volume and number, and leaves out an unknown one rather than sending it empty", () => {
    expect(out).toContain("<journal_volume><volume>36</volume></journal_volume><issue>2</issue></journal_issue>");
    const noIssue = buildCrossrefDeposit({ doi: "10.5555/x", title: "T", authors: [], year: 2026, volume: null, number: null, slug: "t", batchId: "b", timestamp: "1" });
    expect(noIssue).toContain("</publication_date></journal_issue>");
    expect(noIssue).not.toContain("<volume>");
    expect(noIssue).not.toContain("<issue>");
  });
});

describe("buildCrossrefDeposit: subtitle", () => {
  const base = { doi: "10.5555/x", title: "Being and Time", authors: [], year: 2026, volume: 1, number: 1, slug: "t", batchId: "b", timestamp: "1" };

  it("sends the subtitle after the title, inside <titles>", () => {
    const xml = buildCrossrefDeposit({ ...base, subtitle: "A Reading" });
    expect(xml).toContain("<titles><title>Being and Time</title><subtitle>A Reading</subtitle></titles>");
  });

  it("sends no <subtitle> without one, or with an empty or blank one", () => {
    for (const subtitle of [undefined, null, "", "   "]) {
      const xml = buildCrossrefDeposit({ ...base, subtitle });
      expect(xml).toContain("<titles><title>Being and Time</title></titles>");
      expect(xml).not.toContain("<subtitle>");
    }
  });

  it("escapes the subtitle as it does the title", () => {
    const xml = buildCrossrefDeposit({ ...base, subtitle: ' Sartre & "Bad Faith" <revisited> ' });
    expect(xml).toContain("<subtitle>Sartre &amp; &quot;Bad Faith&quot; &lt;revisited&gt;</subtitle>");
  });
});

describe("buildCrossrefDeposit (book review)", () => {
  const base = {
    doi: "10.5555/ea.36.2.014",
    title: "Review of Existential Therapy",
    authors: [{ name: "Sabine du Pont" }],
    year: 2026,
    volume: 36,
    number: 2,
    slug: "review-of-existential-therapy",
    batchId: "b2",
    timestamp: "124",
  };

  it("emits an isReviewOf relation when the reviewed work has an ISBN", () => {
    const out = buildCrossrefDeposit({ ...base, reviewedWork: { title: "Existential Therapy: Distinctive Features", isbn: "978-0415644426" } });
    expect(out).toContain('relationship-type="isReviewOf"');
    expect(out).toContain('identifier-type="isbn">978-0415644426<');
    expect(out).toContain("Existential Therapy: Distinctive Features");
  });

  it("omits the relation without an ISBN (Crossref requires an identifier)", () => {
    const out = buildCrossrefDeposit({ ...base, reviewedWork: { title: "Existential Therapy: Distinctive Features", isbn: null } });
    expect(out).not.toContain("isReviewOf");
  });
});

// --- ORCID + timestamp in the deposit ---

describe("Crossref deposit: ORCID and timestamp", () => {
  const base = {
    doi: "10.5555/ea.37.2.001",
    title: "A Row on the Calm Side",
    year: 2026,
    volume: 37,
    number: 2,
    slug: "a-row-on-the-calm-side",
    batchId: "sea-test",
    timestamp: "20260810130947000",
  };

  it("marks a verified iD authenticated and leaves an asserted one alone", () => {
    const xml = buildCrossrefDeposit({
      ...base,
      authors: [
        { name: "Sabine du Pont", orcid: "https://orcid.org/0000-0002-9000-0017", orcidAuthenticated: true },
        { name: "Marta van Halen", orcid: "0000-0002-1825-0097" },
      ],
    });
    expect(xml).toContain('<ORCID authenticated="true">https://orcid.org/0000-0002-9000-0017</ORCID>');
    // No attribute = Crossref's default of false, which is what an editorially
    // entered iD is.
    expect(xml).toContain("<ORCID>https://orcid.org/0000-0002-1825-0097</ORCID>");
  });

  it("canonicalises a bare iD to the URL form the schema requires", () => {
    const xml = buildCrossrefDeposit({ ...base, authors: [{ name: "A Person", orcid: "0000-0002-1694-233X" }] });
    expect(xml).toContain("<ORCID>https://orcid.org/0000-0002-1694-233X</ORCID>");
  });

  it("drops an iD that would fail Crossref's pattern rather than failing the batch", () => {
    const xml = buildCrossrefDeposit({ ...base, authors: [{ name: "A Person", orcid: "0000-0002-1825-0098" }] });
    expect(xml).not.toContain("<ORCID");
    expect(xml).toContain("<surname>Person</surname>");
  });

  it("stamps 17 digits, so a re-deposit outranks the version OJS left", () => {
    const stamp = crossrefTimestamp(new Date(Date.UTC(2026, 7, 10, 13, 9, 47, 0)));
    expect(stamp).toBe("20260810130947000");
    // The failure this guards: epoch ms is 13 digits and compares LOWER than the
    // 17-digit versions already at Crossref, so the record is silently refused.
    expect(stamp.length).toBe(17);
    expect(Number(stamp)).toBeGreaterThan(20260310164906000);
  });
});

describe("Crossref deposit: page numbers", () => {
  // 🛑 VERIFIED AGAINST THE REAL SCHEMA, not from memory. crossref4.4.2.xsd's
  // own <xsd:sequence> for journal_article is:
  //
  //   titles, contributors?, jats:abstract*, publication_date+, acceptance_date?,
  //   pages?, publisher_item?, (crossmark | fr/ai/ct:program), rel:program?,
  //   archive_locations?, scn_policies?, doi_data, citation_list?
  //
  // so `pages` goes after publication_date and BEFORE the AccessIndicators
  // licence and the relations isReviewOf. common4.4.2.xsd defines <pages> as
  // first_page (required), last_page?, other_pages?, and states that punctuation
  // is allowed only in other_pages — hence no en dash inside the element.
  //
  // All three cases below validate with xmllint against that schema set. This
  // test is the cheap repeatable guard; the schema run is the expensive one
  // behind it.
  const base = {
    doi: "10.5555/ea.37.2.004",
    title: "Estuaries and Existential Psychotherapy",
    authors: [{ name: "Anna C. Rétvári" }],
    year: 2026,
    volume: 37,
    number: 2,
    slug: "estuaries",
    license: "https://creativecommons.org/licenses/by-nc/4.0/",
    batchId: "sea-check-1",
    timestamp: "20260818000000000",
  };

  it("emits first and last page, with no punctuation between them", () => {
    const out = buildCrossrefDeposit({ ...base, firstPage: 259, lastPage: 273 });
    expect(out).toContain("<pages><first_page>259</first_page><last_page>273</last_page></pages>");
    expect(out).not.toContain("259–273");
  });

  it("emits the first page alone when the last one was refused as impossible", () => {
    // Four real articles record a last page before the first (e.g. 168→22).
    // usablePages() drops the last one; the deposit must still be valid, and
    // last_page is optional in the schema precisely for this.
    const out = buildCrossrefDeposit({ ...base, firstPage: 168, lastPage: null });
    expect(out).toContain("<pages><first_page>168</first_page></pages>");
    expect(out).not.toContain("<last_page>");
  });

  it("omits <pages> entirely when there is no usable range", () => {
    // Six real articles. An empty <pages> would be schema-invalid — first_page
    // is required inside it — so the element has to disappear, not empty out.
    const out = buildCrossrefDeposit({ ...base, firstPage: null, lastPage: null });
    expect(out).not.toContain("<pages>");
    expect(out).not.toContain("<first_page>");
  });

  it("places <pages> after publication_date and before the licence and doi_data", () => {
    // Order is not cosmetic here: Crossref validates the sequence, and an
    // element in the wrong place fails the whole deposit.
    const out = buildCrossrefDeposit({ ...base, firstPage: 259, lastPage: 273 });
    const article = out.slice(out.indexOf("<journal_article"));
    const at = (needle: string): number => article.indexOf(needle);
    expect(at("<pages>")).toBeGreaterThan(at("</publication_date>"));
    expect(at("<pages>")).toBeLessThan(at("AccessIndicators"));
    expect(at("<pages>")).toBeLessThan(at("<doi_data>"));
  });
});
