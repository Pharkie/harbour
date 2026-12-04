import { describe, expect, it } from "vitest";

import { singleArticleToc, type RebuildTarget } from "../../src/services/article-rebuild.js";

// The one-entry toc.json a single-article rebuild runs against.
//
// 🛑 The page range is the whole point. `pdf_page_start`/`_end` are 0-BASED PDF
// indices — split2_split_pdf.py hands them to PyMuPDF's `insert_pdf(from_page=)`
// — and the uploaded file is the article and nothing else. Off by one here
// silently drops the first or last page of a published article, which is the
// kind of failure nobody notices until a reader does.
const target: RebuildTarget = {
  articleId: "11111111-1111-1111-1111-111111111111",
  title: "Psychophobia: how does it come into our practice and how might we reduce its impact?",
  section: "Articles",
  authors: "Rezgar Mohammadi",
  volume: 37,
  issue: 2,
  expectedPages: 18,
};

describe("singleArticleToc", () => {
  it("covers the whole uploaded PDF, 0-based and inclusive", () => {
    const toc = singleArticleToc(target, { sourcePdf: "/work/x/input/a.pdf", pageCount: 18, splitPdf: "01-psychophobia.pdf" });
    expect(toc.articles).toHaveLength(1);
    // 18 pages is indices 0..17. Not 1..18, and not 0..18.
    expect(toc.articles[0]!.pdf_page_start).toBe(0);
    expect(toc.articles[0]!.pdf_page_end).toBe(17);
    expect(toc.total_pdf_pages).toBe(18);
  });

  it("handles a one-page article without inverting the range", () => {
    const toc = singleArticleToc(target, { sourcePdf: "/work/x/input/a.pdf", pageCount: 1, splitPdf: "01-psychophobia.pdf" });
    expect(toc.articles[0]!.pdf_page_start).toBe(0);
    expect(toc.articles[0]!.pdf_page_end).toBe(0);
  });

  it("refuses an empty PDF rather than emitting a negative range", () => {
    expect(() => singleArticleToc(target, { sourcePdf: "/work/x/input/a.pdf", pageCount: 0, splitPdf: "01-psychophobia.pdf" })).toThrow(/no pages/i);
  });

  it("carries the article's own title, byline and section", () => {
    const toc = singleArticleToc(target, { sourcePdf: "/work/x/input/a.pdf", pageCount: 18, splitPdf: "01-psychophobia.pdf" });
    expect(toc.articles[0]).toMatchObject({
      title: target.title,
      authors: "Rezgar Mohammadi",
      section: "Articles",
    });
    expect(toc.volume).toBe(37);
    expect(toc.issue).toBe(2);
  });

  it("sets split_pdf, without which pipe1d skips the article in SILENCE", () => {
    // In the real pipeline `article_pdf()` in lib/paths.py returns
    // None when the entry has no `split_pdf`, pipe1d `continue`s, and the stage
    // still reports ok — "0 written ... (of 0)" with a green tick on screen.
    const toc = singleArticleToc(target, { sourcePdf: "/work/x/input/a.pdf", pageCount: 4, splitPdf: "01-psychophobia.pdf" });
    expect(toc.articles[0]!.split_pdf).toBe("01-psychophobia.pdf");
  });

  it("points at the uploaded file, since that is what split reads", () => {
    const toc = singleArticleToc(target, { sourcePdf: "/work/abc/input/corrected.pdf", pageCount: 4, splitPdf: "01-psychophobia.pdf" });
    expect(toc.source_pdf).toBe("/work/abc/input/corrected.pdf");
  });
});
