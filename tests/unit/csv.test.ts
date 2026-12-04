import { describe, expect, it } from "vitest";

import { csvCell, toCsv } from "../../src/lib/csv.js";

// The one CSV cell writer (lib/csv.ts): every Harbour CSV goes through it, so a
// name typed as a formula never runs in the spreadsheet it lands in.

describe("csvCell", () => {
  it("makes a cell that starts like a formula inert", () => {
    for (const start of ["=", "+", "-", "@"]) expect(csvCell(`${start}1+1`)).toBe(`'${start}1+1`);
    // A tab and a carriage return start a formula too (the OWASP list); the
    // carriage return also has to be quoted to stay inside its cell.
    expect(csvCell("\t=1+1")).toBe("'\t=1+1");
    expect(csvCell("\r=1+1")).toBe(`"'\r=1+1"`);
  });

  it("quotes a quote, a comma or a line break, and leaves plain text alone", () => {
    expect(csvCell('Say "hello"')).toBe('"Say ""hello"""');
    expect(csvCell("Okafor, Ada")).toBe('"Okafor, Ada"');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell("Ada Okafor")).toBe("Ada Okafor");
    expect(csvCell(null)).toBe("");
    expect(csvCell(12)).toBe("12");
  });

  it("neutralises before it quotes, so a quoted formula stays inert", () => {
    expect(csvCell('=HYPERLINK("https://example.org","x")')).toBe(`"'=HYPERLINK(""https://example.org"",""x"")"`);
  });
});

describe("toCsv", () => {
  it("escapes the header as well as the rows", () => {
    expect(toCsv(["Programme biography, 150 to 200 words", "=SUM(A1)"], [["a", null]])).toBe(`"Programme biography, 150 to 200 words",'=SUM(A1)\na,`);
  });
});
