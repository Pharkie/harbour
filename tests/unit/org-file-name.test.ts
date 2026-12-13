import { describe, expect, it } from "vitest";

import { filePrefix } from "../../src/lib/org.js";

describe("filePrefix", () => {
  it("lower-cases a short name", () => {
    expect(filePrefix("ACME")).toBe("acme");
  });
  it("turns anything else into single hyphens, none at the ends", () => {
    expect(filePrefix("Book Club & Co.")).toBe("book-club-co");
  });
});
