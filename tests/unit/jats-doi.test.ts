import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { parseXml, findAll, textOf } from "../../src/lib/jats.js";
import { readJatsDoi, writeJatsDoi } from "../../src/lib/jats-doi.js";

// Written by pipe3_generate_jats.generate_article_jats from a made-up editorial,
// so one side of these assertions is the pipeline's own output, not XML composed
// here to match the implementation. It carries a publisher-id AND an OJS-shaped
// DOI: the case this code exists for, replacing an OJS DOI with Harbour's
// without disturbing anything else.
const REAL = new URL("../fixtures/jats/editorial.jats.xml", import.meta.url);

const MINIMAL = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<article article-type="editorial" xml:lang="en" dtd-version="1.3">',
  "<front>",
  "<article-meta>",
  '<article-id pub-id-type="publisher-id">9819</article-id>',
  "<title-group><article-title>Editorial</article-title></title-group>",
  "</article-meta>",
  "</front>",
  "</article>",
  "",
].join("\n");

describe("readJatsDoi", () => {
  it("returns null when there is no DOI", () => {
    expect(readJatsDoi(MINIMAL)).toBeNull();
  });

  it("reads one that is there", () => {
    const { xml } = writeJatsDoi(MINIMAL, "10.5555/ea.38.1.001");
    expect(readJatsDoi(xml)).toBe("10.5555/ea.38.1.001");
  });
});

describe("writeJatsDoi", () => {
  it("inserts after publisher-id, which is where JATS wants article-id", () => {
    const r = writeJatsDoi(MINIMAL, "10.5555/ea.38.1.001");

    expect(r.changed).toBe(true);
    expect(r.reason).toBe("inserted");
    const lines = r.xml.split("\n");
    const pub = lines.findIndex((l) => l.includes("publisher-id"));
    const doi = lines.findIndex((l) => l.includes('pub-id-type="doi"'));
    const title = lines.findIndex((l) => l.includes("title-group"));
    expect(doi).toBe(pub + 1);
    expect(doi).toBeLessThan(title);
  });

  it("inserts directly after article-meta when there is no publisher-id", () => {
    const noPub = MINIMAL.replace(/<article-id pub-id-type="publisher-id">.*\n/, "");
    const r = writeJatsDoi(noPub, "10.5555/ea.38.1.001");
    const lines = r.xml.split("\n");
    expect(lines[lines.findIndex((l) => l.includes("<article-meta>")) + 1]).toContain('pub-id-type="doi"');
  });

  it("replaces an existing DOI and reports what it was", () => {
    const first = writeJatsDoi(MINIMAL, "10.5555/zz7bt482").xml;

    const r = writeJatsDoi(first, "10.5555/ea.38.1.001");

    expect(r).toMatchObject({ changed: true, reason: "replaced", previous: "10.5555/zz7bt482" });
    expect(readJatsDoi(r.xml)).toBe("10.5555/ea.38.1.001");
    // Exactly one, not two.
    expect(r.xml.match(/pub-id-type="doi"/g)).toHaveLength(1);
  });

  it("is a no-op when the DOI is already right, so a re-run rewrites nothing", () => {
    const once = writeJatsDoi(MINIMAL, "10.5555/ea.38.1.001").xml;

    const again = writeJatsDoi(once, "10.5555/ea.38.1.001");

    expect(again.changed).toBe(false);
    expect(again.xml).toBe(once);
  });

  it("escapes XML metacharacters rather than emitting them raw", () => {
    const r = writeJatsDoi(MINIMAL, "10.5555/a&b");
    expect(r.xml).toContain("10.5555/a&amp;b");
  });

  it("throws on a file with no article-meta instead of returning it unchanged", () => {
    expect(() => writeJatsDoi("<article><front/></article>", "10.1/x")).toThrow(/article-meta/);
  });

  it("touches nothing else in the document", () => {
    const r = writeJatsDoi(MINIMAL, "10.5555/ea.38.1.001");
    const removed = r.xml.replace(/<article-id pub-id-type="doi">.*<\/article-id>\n/, "");
    expect(removed).toBe(MINIMAL);
  });
});

describe("against a file the pipeline generated", () => {
  it("the fixture carries a publisher-id and an OJS DOI", () => {
    const xml = readFileSync(REAL, "utf8");
    expect(xml).toContain('pub-id-type="publisher-id"');
    // OJS's shape: prefix + an 8-character random suffix. Not Harbour's `ea.`.
    expect(readJatsDoi(xml)).toMatch(/^10\.5555\/[a-z0-9]{8}$/);
  });

  it("stays parseable, and the DOI lands where lib/jats.ts reads it", () => {
    const xml = readFileSync(REAL, "utf8");

    const { xml: out } = writeJatsDoi(xml, "10.5555/ea.38.1.001");

    // Read it back through the reader the importer uses, not through the regex.
    const ids = findAll(parseXml(out), "article-id").filter(
      (n) => n.attrs["pub-id-type"] === "doi",
    );
    expect(ids).toHaveLength(1);
    expect(textOf(ids[0] ?? null)).toBe("10.5555/ea.38.1.001");
  });

  it("swaps the OJS DOI for Harbour's and changes nothing else", () => {
    const xml = readFileSync(REAL, "utf8");
    const ojsDoi = readJatsDoi(xml);

    const r = writeJatsDoi(xml, "10.5555/ea.38.1.001");

    expect(r).toMatchObject({ changed: true, reason: "replaced", previous: ojsDoi });
    // A replace, so the line count is untouched...
    expect(r.xml.split("\n").length).toBe(xml.split("\n").length);
    // ...and the only textual difference is the DOI itself.
    expect(r.xml.replace("10.5555/ea.38.1.001", ojsDoi as string)).toBe(xml);
  });
});
