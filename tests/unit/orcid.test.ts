import { describe, expect, it } from "vitest";

import { displayOrcid, hasValidChecksum, normaliseOrcid, orcidError } from "../../src/lib/orcid.js";

/** The pattern Crossref's common4.4.2.xsd enforces on <ORCID>, which is what
 *  rejects a bad value at deposit:
 *  `https?://orcid.org/[0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{3}[X0-9]{1}`. */
const CROSSREF_ORCID_RE = /^https?:\/\/orcid\.org\/\d{4}-\d{4}-\d{4}-\d{3}[X0-9]$/;

// Real iDs below: 0000-0002-1825-0097 is ORCID's own documented example;
// 0000-0003-2744-9978 is Simon du Plock's, as printed in 36.2 and deposited
// with the journal's DOIs.
describe("normaliseOrcid", () => {
  it.each([
    ["0000-0002-1825-0097", "https://orcid.org/0000-0002-1825-0097"],
    ["https://orcid.org/0000-0002-1825-0097", "https://orcid.org/0000-0002-1825-0097"],
    ["http://orcid.org/0000-0002-1825-0097", "https://orcid.org/0000-0002-1825-0097"],
    ["orcid.org/0000-0002-1825-0097", "https://orcid.org/0000-0002-1825-0097"],
    ["https://orcid.org/0000-0002-1825-0097/", "https://orcid.org/0000-0002-1825-0097"],
    ["  0000-0003-2744-9978  ", "https://orcid.org/0000-0003-2744-9978"],
  ])("accepts %s", (input, expected) => {
    expect(normaliseOrcid(input)).toBe(expected);
  });

  it("keeps a trailing X check digit", () => {
    // 0000-0002-1694-233X — ORCID's other documented example, checksum X.
    expect(normaliseOrcid("0000-0002-1694-233X")).toBe("https://orcid.org/0000-0002-1694-233X");
  });

  it.each([
    [null], [undefined], [""], ["not an orcid"],
    ["0000-0002-1825-0098"],          // right shape, wrong check digit
    ["0000-0002-1825-009"],           // too short
    ["https://orcid.org/abcd-efgh-ijkl-mnop"],
  ])("rejects %s", (input) => {
    expect(normaliseOrcid(input as string | null)).toBeNull();
  });
});

describe("hasValidChecksum", () => {
  it("accepts real iDs and rejects a transposed digit", () => {
    expect(hasValidChecksum("0000-0002-1825-0097")).toBe(true);
    expect(hasValidChecksum("0000-0003-2744-9978")).toBe(true);
    expect(hasValidChecksum("0000-0002-8125-0097")).toBe(false);
  });
});

describe("what normaliseOrcid stores, Crossref accepts", () => {
  it.each(["0000-0002-1825-0097", "http://orcid.org/0000-0002-1694-233X/", "orcid.org/0000-0003-2744-9978"])("%s", (input) => {
    expect(normaliseOrcid(input)).toMatch(CROSSREF_ORCID_RE);
  });
});

describe("displayOrcid", () => {
  it("gives the bare iD for the page", () => {
    expect(displayOrcid("https://orcid.org/0000-0002-1825-0097")).toBe("0000-0002-1825-0097");
    expect(displayOrcid("rubbish")).toBeNull();
  });
});

describe("orcidError", () => {
  it("passes an iD in any form people paste, and nothing typed", () => {
    for (const ok of ["0000-0002-1825-0097", "orcid.org/0000-0002-1825-0097", "https://orcid.org/0000-0002-1825-0097/", "", "  ", null]) {
      expect(orcidError(ok)).toBeNull();
    }
  });

  it("says a wrong check character is a typing slip, and names the author when asked", () => {
    expect(orcidError("0000-0002-1825-0098")).toMatch(/^That ORCID iD has a mistyped character/);
    expect(orcidError("0000-0002-1825-0098", "Anna C. Rédei")).toMatch(/^The ORCID iD for Anna C. Rédei has a mistyped character/);
  });

  it("shows the shape when it is not an iD at all", () => {
    expect(orcidError("1825-0097")).toMatch(/One looks like 0000-0002-1825-0097/);
  });
});
