import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";

import { allText, extractPdfText, looksLikeTextLayer, MIN_CHARS_PER_PAGE } from "../../src/services/pdf-text.js";

// Reading the text layer out of a PDF — the step that puts the Hermeneutic
// Circular back issues into the archive search.
//
// 🛑 AGAINST A REAL PDF, NOT A MOCK. The whole risk in this module is whether a
// pure-JavaScript reader actually gets the words out of a real file, so a
// stubbed `unpdf` would test nothing worth testing. The PDFs here are BUILT
// with pdf-lib rather than committed, because the 26 real issues are 264.3 MB
// and must never enter git (docs/hermeneutic-circular-archive.md) — and a
// generated PDF is a real one: real xref table, real embedded font, real
// content stream, real text layer.
//
// What a generated file cannot stand in for is thirteen years of
// professionally typeset magazine. How the real issues extract, against
// poppler's `pdftotext`, is recorded in docs/journal-search-audit.md and
// docs/hermeneutic-circular-archive.md rather than asserted here.

/** A PDF with one page per string, each drawn as real text. */
async function pdfWithPages(pages: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const line of pages) {
    // A4 at 72dpi — the size every real issue declares as its TrimBox.
    const page = doc.addPage([595, 842]);
    if (line) page.drawText(line, { x: 48, y: 760, size: 12, font, maxWidth: 499, lineHeight: 16 });
  }
  return doc.save();
}

describe("extractPdfText", () => {
  it("reads the words back out of a real PDF, page by page", async () => {
    const extracted = await extractPdfText(await pdfWithPages(["Quarterly Circular", "haecceity and the clinic", "the vice-chair reports"]));
    expect(extracted.pages).toHaveLength(3);
    expect(extracted.pages[0]).toContain("Quarterly Circular");
    expect(extracted.pages[1]).toContain("haecceity");
    expect(extracted.pages[2]).toContain("vice-chair");
  });

  // 🛑 THE PAGES STAY APART. `hc_issue_page` stores one row per page and the
  // result row names the page it matched, so a joined string would have to be
  // split again — and a page break leaves no mark in extracted text that a
  // paragraph break does not, making that split guesswork.
  it("keeps a word on the page it was printed on", async () => {
    const extracted = await extractPdfText(await pdfWithPages(["alpha", "beta", "gamma"]));
    expect(extracted.pages.findIndex((p) => p.includes("beta"))).toBe(1);
    expect(extracted.pages[0]).not.toContain("beta");
  });

  // A full-page advertisement or photograph extracts to nothing. The row is
  // still stored, or `count(*)` would report a 3-page issue as 2 pages —
  // differently per issue, for no reason a reader could guess.
  it("returns an empty string for a page with no text, and still counts it", async () => {
    const extracted = await extractPdfText(await pdfWithPages(["a page of words", "", "another page of words"]));
    expect(extracted.pages).toHaveLength(3);
    expect(extracted.pages[1]).toBe("");
  });

  it("joins pages with a newline, so the last word of one cannot fuse to the first of the next", async () => {
    const extracted = await extractPdfText(await pdfWithPages(["ends", "begins"]));
    expect(allText(extracted)).toContain("ends\nbegins");
    // The fused token is what an indexer would otherwise store and match on.
    expect(allText(extracted)).not.toContain("endsbegins");
  });
});

describe("looksLikeTextLayer", () => {
  // A scan parses perfectly happily and yields a handful of characters of stray
  // furniture. Indexed, that is an issue matching almost nothing — a silent
  // hole in the archive rather than a failure anybody sees.
  it("rejects a PDF whose pages carry almost no text", async () => {
    const extracted = await extractPdfText(await pdfWithPages(["", "", ""]));
    expect(looksLikeTextLayer(extracted)).toBe(false);
  });

  it("accepts a PDF with a real text layer", async () => {
    const paragraph = "The vice-chair reports on the work of the subcommittee. ".repeat(8);
    const extracted = await extractPdfText(await pdfWithPages([paragraph, paragraph]));
    expect(allText(extracted).length / extracted.pages.length).toBeGreaterThanOrEqual(MIN_CHARS_PER_PAGE);
    expect(looksLikeTextLayer(extracted)).toBe(true);
  });

  // 🛑 THE THRESHOLD IS PER PAGE, NOT PER DOCUMENT. A 40-page scan with one
  // readable cover page would clear a whole-document floor and be indexed as if
  // the other 39 pages were blank.
  it("rejects a long document whose text is all on one page", async () => {
    const dense = "words ".repeat(200);
    const extracted = await extractPdfText(await pdfWithPages([dense, "", "", "", "", "", "", "", "", ""]));
    expect(allText(extracted).length).toBeGreaterThan(MIN_CHARS_PER_PAGE);
    expect(looksLikeTextLayer(extracted)).toBe(false);
  });
});
