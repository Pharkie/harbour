import { describe, expect, it } from "vitest";

import { uploadFindings, type UploadArticle } from "../../src/lib/journal-upload-checks";

// Synthetic prose: numbered tokens, so every run of words is unique to its paragraph.
const prose = (prefix: string, n: number): string => `${Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(" ")}.`;

const NAMES = ["Sam Placeholder", "Alex Example", "Robin Sample"];

function article(order: number, over: Partial<UploadArticle> = {}): UploadArticle {
  const one = prose(`a${order}x`, 40);
  const two = prose(`a${order}y`, 40);
  return {
    order,
    title: `Synthetic Article Number ${order}`,
    subtitle: null,
    authors: [NAMES[order - 1]!],
    abstract: null,
    bodyHtml: `<p>${one}</p><p>${two}</p>`,
    references: [],
    section: "Articles",
    firstPage: order * 10,
    lastPage: order * 10 + 1,
    pdfPages: [`Synthetic Article Number ${order}\n${NAMES[order - 1]}\n${one}`, two],
    ...over,
  };
}

const checks = (found: Map<number, { check: string }[]>, order: number): string[] => (found.get(order) ?? []).map((f) => f.check);
const issue = { volume: 99, number: 1 };

describe("uploadFindings", () => {
  it("finds nothing in a clean article", () => {
    expect(uploadFindings([article(1)], issue).size).toBe(0);
  });

  it("finds a doubled paragraph", () => {
    const a = article(1);
    const one = prose("a1x", 40);
    const found = uploadFindings([{ ...a, bodyHtml: `<p>${one}</p><p>${one}</p><p>${prose("a1y", 40)}</p>` }], issue);
    expect(found.get(1)!.find((f) => f.check === "Text appears twice")!.sample).toMatch(/^a1x\d+ a1x/);
  });

  it("finds a body running into the next article", () => {
    const next = article(2, { bodyHtml: `${article(2).bodyHtml}<p>${prose("a2z", 50)}</p>` });
    const runOn = article(1, { bodyHtml: `${article(1).bodyHtml}<p>${prose("a2z", 50)}</p>`, pdfPages: null });
    const found = uploadFindings([runOn, { ...next, pdfPages: null }], issue);
    expect(checks(found, 1)).toContain("Runs into another article");
    expect(found.get(1)!.find((f) => f.check === "Runs into another article")!.sample).toBe(next.title);
    expect(checks(found, 2)).toContain("Runs into another article");
  });

  it("finds a paragraph split at a page turn", () => {
    const found = uploadFindings([article(1, { bodyHtml: `<p>${prose("a1x", 40).slice(0, -1)} and the ground of</p><p>being stays open. ${prose("a1y", 40)}</p>`, pdfPages: null })], issue);
    expect(found.get(1)!.find((f) => f.check === "Paragraph split at a page turn")!.sample).toBe("a1x39 and the ground of / being stays open. a1y0");
  });

  it("finds a word mixing Latin and Cyrillic letters", () => {
    // The "е" in "Placeholdеr" is Cyrillic.
    const found = uploadFindings([article(1, { title: "Synthetic Article on Placeholdеr Thinking", pdfPages: null })], issue);
    expect(checks(found, 1)).toContain("Mixed alphabets in a word");
  });

  it("finds a page range that disagrees with the PDF", () => {
    const found = uploadFindings([article(1, { lastPage: 14 })], issue);
    expect(checks(found, 1)).toContain("PDF pages differ from the page range");
  });

  it("finds an author listed twice", () => {
    const found = uploadFindings([article(1, { authors: ["Sam Placeholder", "Sam Placeholder"] })], issue);
    expect(checks(found, 1)).toContain("Author listed twice");
  });
});
