// Cell formatters and column definitions for the CSV downloads (the event
// attendee list and the journal export). Each formatter is a decision taken
// from an importer's documentation; the comments say which, because the
// obvious-looking alternative is wrong in a way that only shows up in someone
// else's system months later.

import { londonDayKey } from "./format.js";

/**
 * ISO 8601 date, `YYYY-MM-DD`.
 *
 * Four of the researched platforms require ISO. membermojo requires
 * `dd/mm/yyyy` and MembershipWorks `MMM DD YYYY` — both a column reformat in
 * Excel, and the README gives the recipe. One unambiguous format beats a format
 * picker nobody can audit, and `01/02/2026` is a different day either side of
 * the Atlantic.
 *
 * The London day, as the screens give it: a period ending at London midnight
 * in BST is 23:00 UTC the day before, and its UTC day would put the export a
 * day behind the record.
 */
export const isoDate = (d: Date | string | null | undefined): string => {
  if (!d) return "";
  const date = typeof d === "string" ? new Date(d) : d;
  return Number.isNaN(date.getTime()) ? "" : londonDayKey(date);
};

/** Full ISO 8601 timestamp in UTC, for the columns where the time matters. */
export const isoTimestamp = (d: Date | string | null | undefined): string => {
  if (!d) return "";
  const date = typeof d === "string" ? new Date(d) : d;
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
};

/**
 * Pennies → `"45.00"`. Always two decimals, never a currency symbol.
 *
 * 🛑 Deliberately NOT lib/format.ts's `penniesToPounds`, which gives `"18"` for
 * a whole number of pounds because it feeds a form field that draws its own £.
 * Importers expect a fixed-point decimal, and a column that is sometimes `18`
 * and sometimes `18.50` invites a spreadsheet to type it as text. The currency
 * goes in its own ISO-4217 column: MemberPress has no currency field at all
 * (it is an account setting), so the value must stand alone.
 */
export const money = (pennies: number | null | undefined): string =>
  pennies == null ? "" : (pennies / 100).toFixed(2);

/** `Yes` / `No`, literally those words — what White Fuse and Wild Apricot take. */
export const yesNo = (v: boolean | null | undefined): string => (v == null ? "" : v ? "Yes" : "No");

/**
 * Free text flattened to one line.
 *
 * Bios and addresses contain newlines. RFC 4180 permits them inside quoted
 * fields and the CSV writer quotes correctly — but a surprising number of
 * importers and spreadsheet paste paths break the record there anyway, and a
 * bio is not worth a corrupted row. Collapsed, not truncated: nothing is lost.
 */
export const oneLine = (s: string | null | undefined): string =>
  (s ?? "").replace(/\s*\r?\n\s*/g, " ").replace(/\s{2,}/g, " ").trim();

/** Blank means blank — never `NULL`, `N/A`, `-` or `0000-00-00`. */
export const plain = (s: string | null | undefined): string => (s ?? "").trim();

/**
 * Several values in one cell: pipe-separated, no spaces (`Therapy|Supervision`),
 * as White Fuse specifies. Commas would need quoting and invite a split on the
 * wrong character. Empty entries are dropped rather than leaving `A||B`.
 */
export const multi = (vs: readonly (string | null | undefined)[] | null | undefined): string =>
  (vs ?? []).map((v) => (v ?? "").trim()).filter(Boolean).join("|");

/** One column: the header a stranger reads, and what it means. */
export type ColumnDef = {
  /** The header, exactly as it appears in the CSV. */
  column: string;
  /** Plain-English meaning. Becomes the data dictionary row. */
  description: string;
};

/** One file in the archive, and where it sits. */
export type FileDef = {
  /** Path inside the zip. ASCII only — see lib/zip.ts. */
  path: string;
  /** One line for the README's contents list. */
  purpose: string;
  columns: ColumnDef[];
};

/** The data dictionary: every column of every file, derived from the above. */
export function dataDictionaryRows(files: readonly FileDef[]): string[][] {
  const rows: string[][] = [];
  for (const f of files) {
    for (const [i, col] of f.columns.entries()) {
      rows.push([f.path, String(i + 1), col.column, col.description]);
    }
  }
  return rows;
}

export const DATA_DICTIONARY_HEADER = ["File", "Column position", "Column", "What it means"];
