import { describe, expect, it } from "vitest";

import { applyCorrections, bodyRefusals, cutRefusals, trimRunOn } from "../../src/lib/joint-reviews.js";
import { sumArticleDays } from "../../src/lib/umami-backfill.js";

// The joint reviews' body cut and print corrections (lib/joint-reviews.ts). The
// organisation's own list is src/site/joint-reviews.ts; tests/unit/joint-reviews-data.test.ts
// pins it. The data change itself is pinned in journal-retire.integration.test.ts.
describe("trimRunOn", () => {
  const PARA = "<p>A paragraph long enough to identify the review it belongs to, written by its own reviewer.</p>";
  const NEXT = "<p>The next review's opening paragraph, which the pipeline carried into the review before it.</p>";

  it("cuts at the next review's header line and keeps the signature", () => {
    const body = `${PARA}<p><strong>Jane Reviewer</strong></p><p>* The Meanings of Death by John Bowker (1993).</p>${NEXT}`;
    const out = trimRunOn(body, { title: "Book Review: The Meanings of Death", bodyHtml: NEXT });
    expect(out.body).toBe(`${PARA}<p><strong>Jane Reviewer</strong></p>`);
    expect(bodyRefusals(out.body, { doi: "x", bodyHtml: NEXT })).toEqual([]);
  });

  it("cuts a blockquote open at the cut whole, and leaves a body that does not run on alone", () => {
    const body = `${PARA}<blockquote>${NEXT}</blockquote>`;
    expect(trimRunOn(body, { title: "Book Review: Unrelated", bodyHtml: NEXT }).body).toBe(PARA);
    expect(trimRunOn(PARA, { title: "Book Review: Unrelated", bodyHtml: NEXT })).toEqual({ body: PARA, removed: null });
    expect(trimRunOn(PARA, null)).toEqual({ body: PARA, removed: null });
  });

  it("cuts the outermost blockquote open at the cut, with a closed quote nested inside it", () => {
    const body = `${PARA}<blockquote><p>Lead-in.</p><blockquote><p>Inner.</p></blockquote>${NEXT}</blockquote>`;
    expect(trimRunOn(body, { title: "Book Review: Unrelated", bodyHtml: NEXT }).body).toBe(PARA);
  });

  it("refuses a doubled paragraph, the next review's text, or no paragraph at all", () => {
    expect(bodyRefusals(`${PARA}${PARA}`, null)).toHaveLength(1);
    expect(bodyRefusals(`${PARA}${NEXT}`, { doi: "x", bodyHtml: NEXT })).toHaveLength(1);
    expect(bodyRefusals("", null)).toEqual(["has no paragraph of text"]);
  });

  it("refuses a cut that leaves nothing or takes more than half the body", () => {
    const all = trimRunOn(NEXT, { title: "Book Review: Unrelated", bodyHtml: NEXT });
    expect(all.body).toBe("");
    expect(cutRefusals(NEXT, all)).toHaveLength(2);
    const most = `${PARA}${NEXT}${NEXT.replace("opening", "second")}`;
    expect(cutRefusals(most, trimRunOn(most, { title: "Book Review: Unrelated", bodyHtml: NEXT + NEXT.replace("opening", "second") }))).toHaveLength(1);
    expect(cutRefusals(PARA, { body: PARA, removed: null })).toEqual([]);
  });
});

describe("print corrections", () => {
  it("applies each correction once, and refuses one whose text is missing or found twice", () => {
    const body = "<p>their own fce and flavour</p>";
    expect(applyCorrections(body, [{ before: "own fce and", after: "own focus and" }])).toEqual({ body: "<p>their own focus and flavour</p>", applied: 1, refused: [] });
    expect(applyCorrections(body, [{ before: "absent", after: "x" }]).refused).toHaveLength(1);
    expect(applyCorrections(`${body}${body}`, [{ before: "own fce and", after: "x" }]).refused).toHaveLength(1);
    // A replacement holding "$&" is taken literally.
    expect(applyCorrections(body, [{ before: "fce", after: "$&" }]).body).toBe("<p>their own $& and flavour</p>");
  });
});

describe("sumArticleDays", () => {
  it("adds up two OJS ids' rows for one article and day", () => {
    const rows = [
      { articleId: "a", day: "2026-08-01", pageViews: 2, downloads: 1 },
      { articleId: "a", day: "2026-08-01", pageViews: 3, downloads: 0 },
      { articleId: "a", day: "2026-08-02", pageViews: 1, downloads: 0 },
    ];
    expect(sumArticleDays(rows)).toEqual([
      { articleId: "a", day: "2026-08-01", pageViews: 5, downloads: 1 },
      { articleId: "a", day: "2026-08-02", pageViews: 1, downloads: 0 },
    ]);
    expect(rows[0]!.pageViews).toBe(2);
  });
});
