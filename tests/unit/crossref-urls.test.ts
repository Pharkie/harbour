import { describe, expect, it } from "vitest";

import {
  articleResourceUrl,
  crossrefHeader,
  doiPrefix,
  groupByPrefix,
  issueResourceUrl,
  MAX_FILE_BYTES,
  MAX_URLS_PER_FILE,
  renderCrossrefUrlFile,
  splitCrossrefUrlFiles,
} from "../../src/lib/crossref-urls.js";
import { buildCrossrefDeposit, buildIssueCrossrefDeposit } from "../../src/services/doi.js";
import { baseUrl } from "../../src/lib/env.js";

// The format below is pinned to Crossref's own documentation:
// https://www.crossref.org/documentation/register-maintain-records/maintaining-your-metadata/updating-your-metadata/
//   · header "H: email=…;fromPrefix=10.xxxx" — capital H, space after the colon
//   · tab between DOI and URL
//   · "The file upload size limit for this operation is 400 KB."
//   · "If you have more than 3,000 URLs to update, you should break them into
//      smaller files."
//   · "Only DOIs of the same owning prefix may be updated together"

describe("crossref bulk URL update format", () => {
  it("writes the documented header", () => {
    expect(crossrefHeader("info@example.org", "10.5555")).toBe("H: email=info@example.org;fromPrefix=10.5555");
  });

  it("separates DOI and URL with a tab, and ends with a newline", () => {
    const out = renderCrossrefUrlFile("a@example.org", "10.5555", [
      { doi: "10.5555/ea.37.2.001", url: "https://example.org/journal/a" },
      { doi: "10.5555/ea.37.2.002", url: "https://example.org/journal/b" },
    ]);
    const lines = out.split("\n");
    expect(lines[0]).toBe("H: email=a@example.org;fromPrefix=10.5555");
    expect(lines[1]).toBe("10.5555/ea.37.2.001\thttps://example.org/journal/a");
    expect(lines[1]?.split("\t")).toHaveLength(2);
    expect(out.endsWith("\n")).toBe(true);
  });

  it("uses the limits Crossref states", () => {
    expect(MAX_URLS_PER_FILE).toBe(3000);
    expect(MAX_FILE_BYTES).toBe(400 * 1024);
  });
});

describe("prefix handling", () => {
  it("reads the owning prefix, and rejects what isn't a DOI", () => {
    expect(doiPrefix("10.5555/ea.37.2.001")).toBe("10.5555");
    expect(doiPrefix(" 10.1234/x ")).toBe("10.1234");
    expect(doiPrefix("ea.37.2.001")).toBeNull();
    expect(doiPrefix("https://doi.org/10.5555/x")).toBeNull();
    expect(doiPrefix("")).toBeNull();
  });

  it("splits a mixed corpus into one group per prefix", () => {
    // The imported corpus came from OJS; a second prefix in the data would
    // otherwise be written into a file whose header claims a single prefix,
    // which Crossref rejects as a whole.
    const groups = groupByPrefix([
      { doi: "10.5555/a", url: "u1" },
      { doi: "10.1234/b", url: "u2" },
      { doi: "10.5555/c", url: "u3" },
      { doi: "not-a-doi", url: "u4" },
    ]);
    expect([...groups.keys()].sort()).toEqual(["10.1234", "10.5555"]);
    expect(groups.get("10.5555")).toHaveLength(2);
    // The malformed row is dropped rather than smuggled into a group.
    expect([...groups.values()].reduce((n, r) => n + r.length, 0)).toBe(3);
  });
});

describe("splitting into uploadable files", () => {
  const rows = (n: number, urlLen = 40) =>
    Array.from({ length: n }, (_, i) => ({
      doi: `10.5555/ea.37.2.${String(i).padStart(4, "0")}`,
      url: `https://example.org/journal/${"x".repeat(urlLen)}-${i}`,
    }));

  it("keeps a small corpus in one file", () => {
    const files = splitCrossrefUrlFiles("a@example.org", "10.5555", rows(1412));
    expect(files).toHaveLength(1);
    // Every row survives, and the header is not counted as one.
    expect(files[0]!.trimEnd().split("\n")).toHaveLength(1413);
  });

  it("never exceeds either documented ceiling", () => {
    const files = splitCrossrefUrlFiles("a@example.org", "10.5555", rows(9000));
    expect(files.length).toBeGreaterThan(1);
    for (const f of files) {
      expect(new TextEncoder().encode(f).length).toBeLessThanOrEqual(MAX_FILE_BYTES);
      expect(f.trimEnd().split("\n").length - 1).toBeLessThanOrEqual(MAX_URLS_PER_FILE);
      expect(f.startsWith("H: ")).toBe(true);
    }
  });

  it("splits on BYTES, not row count, when the URLs are long", () => {
    // 3,000 rows is under the row cap but ~1.4 MB of text — a row-count-only
    // split would emit one file Crossref refuses.
    const files = splitCrossrefUrlFiles("a@example.org", "10.5555", rows(3000, 400));
    expect(files.length).toBeGreaterThan(1);
    for (const f of files) expect(new TextEncoder().encode(f).length).toBeLessThanOrEqual(MAX_FILE_BYTES);
  });

  it("loses no rows across a split", () => {
    const input = rows(7000);
    const files = splitCrossrefUrlFiles("a@example.org", "10.5555", input);
    const emitted = files.flatMap((f) => f.trimEnd().split("\n").slice(1));
    expect(emitted).toHaveLength(input.length);
    expect(emitted[0]).toBe(`${input[0]!.doi}\t${input[0]!.url}`);
    expect(emitted.at(-1)).toBe(`${input.at(-1)!.doi}\t${input.at(-1)!.url}`);
  });

  it("measures multi-byte characters as bytes", () => {
    // A slug with accented characters is longer in bytes than in code units,
    // and the 400 KB ceiling is a byte ceiling.
    const accented = Array.from({ length: 3000 }, (_, i) => ({ doi: `10.5555/x${i}`, url: `https://example.org/journal/${"é".repeat(200)}-${i}` }));
    for (const f of splitCrossrefUrlFiles("a@example.org", "10.5555", accented)) {
      expect(new TextEncoder().encode(f).length).toBeLessThanOrEqual(MAX_FILE_BYTES);
    }
  });
});

describe("landing-page URLs match what was actually deposited", () => {
  // 🛑 The point of this block. A bulk URL update that invents a path silently
  // re-points every DOI in the corpus at a 404, and the failure is invisible
  // until a reader clicks one.
  //
  // So neither expectation below is a string typed by hand: each is read out of
  // the <resource> element of the real deposit XML that services/doi.ts builds.
  // If doi.ts ever changes its landing-page shape, these fail rather than the
  // export quietly disagreeing with the deposit.
  const resourceOf = (xml: string): string => /<resource>([^<]+)<\/resource>/.exec(xml)?.[1] ?? "";

  it("article URLs match buildCrossrefDeposit's <resource>", () => {
    const xml = buildCrossrefDeposit({
      doi: "10.5555/ea.37.2.001",
      slug: "the-nine-night-flood-experience",
      title: "The Nine-Night Flood Experience",
      authors: [{ name: "Rowena Marchbank" }],
      year: 2026,
      volume: 37,
      number: 2,
      batchId: "b1",
      timestamp: "20260817120000000",
    });
    const deposited = resourceOf(xml);
    expect(deposited).not.toBe("");
    expect(articleResourceUrl(baseUrl(), "the-nine-night-flood-experience")).toBe(deposited);
  });

  it("issue URLs match buildIssueCrossrefDeposit's <resource>", () => {
    const xml = buildIssueCrossrefDeposit({
      doi: "10.5555/ea.37.2",
      slug: "vol-37-no-2",
      title: "Vol. 37 No. 2",
      volume: 37,
      number: 2,
      year: 2026,
      batchId: "b2",
      timestamp: "20260817120000000",
    });
    const deposited = resourceOf(xml);
    expect(deposited).not.toBe("");
    expect(issueResourceUrl(baseUrl(), "vol-37-no-2")).toBe(deposited);
  });

  it("tolerates a base URL with a trailing slash", () => {
    expect(articleResourceUrl("https://x.org/", "a")).toBe("https://x.org/journal/a");
    expect(issueResourceUrl("https://x.org///", "a")).toBe("https://x.org/journal/issues/a");
  });
});
