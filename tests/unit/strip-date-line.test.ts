import { describe, expect, it } from "vitest";
import { stripDateLine } from "../../src/db/seed-website-nav.js";

describe("stripDateLine", () => {
  it("strips the date paragraph when the body opens with it", () => {
    expect(stripDateLine("<p>27 March 2026</p>\n<p>Text</p>", "27 March 2026")).toBe("<p>Text</p>");
  });
  it("strips it after a folded intro line", () => {
    expect(stripDateLine("<p>Intro</p><p>27 March 2026</p><p>Text</p>", "27 March 2026")).toBe("<p>Intro</p><p>Text</p>");
  });
});
