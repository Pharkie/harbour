// The one CSV cell writer. Pure, so the server's exports and the reports'
// in-browser download write cells the same way.
//
// 🛑 FORMULA NEUTRALISATION IS A PROPERTY OF EVERY CSV HARBOUR EMITS. Names,
// practice names and donor names are typed by the public, and a cell starting
// `=`, `+`, `-` or `@` runs as a formula when the file opens in Excel or
// Sheets; so does one starting with a tab or a carriage return (the OWASP
// list). A leading `'` makes the cell inert text.

const FORMULA_START = /^[=+\-@\t\r]/;

/** One cell: neutralised, then quoted if it holds a quote, comma or line break. */
export function csvCell(v: string | number | null | undefined): string {
  let s = v == null ? "" : String(v);
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * A whole file, header first.
 *
 * 🛑 THE HEADER IS ESCAPED TOO. The proposals CSV's columns are question labels
 * an organiser typed, and "Programme biography, 150 to 200 words" unquoted
 * split into two columns and shifted every answer after it one to the left.
 */
export const toCsv = (header: readonly string[], rows: readonly (readonly (string | number | null | undefined)[])[]): string =>
  [header.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n");
