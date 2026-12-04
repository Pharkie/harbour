// Crossref BULK URL UPDATE files — the cheapest insurance the journal has.
//
// A registered DOI is permanent, but the URL it resolves to is not: it is
// whatever was last deposited. Crossref's own cancellation page is explicit that
// a former member's DOIs "will continue to exist and to resolve to your
// registered landing page", while the former member can no longer register or
// update anything:
//   https://www.crossref.org/members-area/canceling/
//
// 🛑 So the last useful act of the Society's Crossref membership is a bulk URL
// update pointing every DOI at wherever the content will permanently live. After
// the membership lapses that door is shut for good, and 1,412 article DOIs point
// at a dead host forever. This module exists so that act needs a script run, not
// a developer who understands the schema.
//
// FORMAT — from Crossref's documentation (see docs/data-export.md on checking
// against the source rather than memory):
//   https://www.crossref.org/documentation/register-maintain-records/maintaining-your-metadata/updating-your-metadata/
//
//   H: email=you@example.org;fromPrefix=10.xxxx
//   10.5555/doi1<TAB>http://www.yourdomain.com/newurl1
//
// Quoted constraints from that page:
//   · "Create a tab-separated list (formatted as a text (.txt) file)"  → .txt, not .tsv
//   · "The file upload size limit for this operation is 400 KB."
//   · "If you have more than 3,000 URLs to update, you should break them into
//      smaller files."
//   · "Only DOIs of the same owning prefix may be updated together using this
//      header."  → hence groupByPrefix() below, which derives the prefix from the
//      data rather than trusting DOI_PREFIX. Imported DOIs came from OJS and a
//      second prefix in the corpus would silently poison a whole file.
//
// Upload is manual: Crossref admin tool → Submissions → Upload, Type = "Bulk URL
// Update". Nothing here talks to Crossref.

/** One DOI and where it should resolve to after the move. */
export type CrossrefUrlRow = { doi: string; url: string };

// The two landing-page shapes. These are NOT free choices — they must match what
// services/doi.ts already put in the `<resource>` element of every deposit, or a
// bulk update silently re-points the whole corpus at 404s. doi.ts builds them
// inline; tests/unit/crossref-urls.test.ts asserts these against the real XML
// that buildCrossrefDeposit / buildIssueCrossrefDeposit emit, so the two cannot
// drift apart without a test failing.
const trimBase = (base: string): string => base.replace(/\/+$/, "");
export const articleResourceUrl = (base: string, slug: string): string => `${trimBase(base)}/journal/${slug}`;
export const issueResourceUrl = (base: string, slug: string): string => `${trimBase(base)}/journal/issues/${slug}`;

/** Crossref's stated ceilings. Exported so the tests assert the real numbers. */
export const MAX_URLS_PER_FILE = 3000;
export const MAX_FILE_BYTES = 400 * 1024;

/**
 * The owning prefix of a DOI — everything before the first slash.
 *
 * Returns null for anything that isn't shaped like a DOI, so a malformed row is
 * dropped loudly by the caller rather than landing in a file that Crossref then
 * rejects wholesale.
 */
export function doiPrefix(doi: string): string | null {
  const m = /^(10\.\d{4,9})\//.exec(doi.trim());
  return m ? (m[1] ?? null) : null;
}

/** Group rows by owning prefix, because one file may only carry one prefix. */
export function groupByPrefix(rows: CrossrefUrlRow[]): Map<string, CrossrefUrlRow[]> {
  const out = new Map<string, CrossrefUrlRow[]>();
  for (const r of rows) {
    const p = doiPrefix(r.doi);
    if (!p) continue;
    const list = out.get(p);
    if (list) list.push(r);
    else out.set(p, [r]);
  }
  return out;
}

/** The `H:` line. Space after the colon and a capital H, both as documented. */
export function crossrefHeader(email: string, prefix: string): string {
  return `H: email=${email};fromPrefix=${prefix}`;
}

const line = (r: CrossrefUrlRow): string => `${r.doi}\t${r.url}`;

/**
 * Render one file: header, then one `DOI<TAB>URL` line each.
 *
 * Trailing newline so the last row is a complete line — a file ending mid-line
 * is the kind of thing an upload parser is entitled to drop.
 */
export function renderCrossrefUrlFile(email: string, prefix: string, rows: CrossrefUrlRow[]): string {
  return [crossrefHeader(email, prefix), ...rows.map(line)].join("\n") + "\n";
}

/**
 * Split one prefix's rows into files that satisfy BOTH ceilings.
 *
 * Size is measured on the rendered bytes, not guessed from the row count: a
 * long slug makes a long line, and 3,000 short rows and 3,000 long ones are not
 * the same file. Byte length is taken with TextEncoder rather than String.length
 * because a single accented character in a slug is two bytes and a 400 KB limit
 * is a limit on bytes.
 *
 * A single row that cannot fit on its own would loop forever, so it is emitted
 * in a file of its own and left for the caller to notice — at these lengths that
 * is unreachable, but "unreachable" is how infinite loops get written.
 */
export function splitCrossrefUrlFiles(email: string, prefix: string, rows: CrossrefUrlRow[]): string[] {
  const files: string[] = [];
  const enc = new TextEncoder();
  const headerBytes = enc.encode(crossrefHeader(email, prefix) + "\n").length;

  let batch: CrossrefUrlRow[] = [];
  let bytes = headerBytes;

  const flush = (): void => {
    if (batch.length) files.push(renderCrossrefUrlFile(email, prefix, batch));
    batch = [];
    bytes = headerBytes;
  };

  for (const r of rows) {
    const rowBytes = enc.encode(line(r) + "\n").length;
    const wouldOverflow = batch.length >= MAX_URLS_PER_FILE || bytes + rowBytes > MAX_FILE_BYTES;
    if (wouldOverflow && batch.length) flush();
    batch.push(r);
    bytes += rowBytes;
  }
  flush();
  return files;
}
