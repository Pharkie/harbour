import { describe, expect, it } from "vitest";

import { isBookReviewSection } from "../../src/lib/journal-sections.js";

describe("isBookReviewSection", () => {
  it("is true for the book-reviews section", () => {
    expect(isBookReviewSection("Book Reviews")).toBe(true);
    expect(isBookReviewSection("Book Review")).toBe(true);
    expect(isBookReviewSection("BOOK REVIEWS")).toBe(true);
  });

  it("is false for the book-reviews EDITORIAL", () => {
    expect(isBookReviewSection("Book Reviews Editorial")).toBe(false);
    expect(isBookReviewSection("Editorial — Book Reviews")).toBe(false);
  });

  it("is false for other sections and empties", () => {
    expect(isBookReviewSection("Articles")).toBe(false);
    expect(isBookReviewSection("Editorial")).toBe(false);
    expect(isBookReviewSection(null)).toBe(false);
    expect(isBookReviewSection(undefined)).toBe(false);
  });
});
