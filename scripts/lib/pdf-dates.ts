// Pin the clock out of a printed PDF, so the same sources always give the same
// bytes.
//
// 🛑 THIS EXISTS BECAUSE A GENERATED PDF IS TRACKED IN GIT. Chromium's PDF
// writer stamps /CreationDate and /ModDate in the Info dictionary with the wall
// clock, to the second, and nothing in the print API turns that off. Two runs
// over identical sources therefore produced files of identical size and
// different md5s. CLAUDE.md tells sessions to run `bun run report:audit-brief`
// (it is what enforces the nine-page cap), so every run dirtied the worktree and
// left a binary merge conflict for whoever merged next.
//
// The fix is a byte patch, not a re-serialisation with a PDF library. Both
// timestamps live in a plain, uncompressed object, so replacing them with a
// string of exactly the same length leaves every offset in the xref table
// valid — and leaves the rest of the file, fonts and all, untouched. A
// replacement of a different length would corrupt the xref silently, which is
// why a length change is a build failure rather than something this pads
// around.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

// Both dates, as PDF literal strings. Backslashes are excluded so this can only
// match a simple string: a date never contains an escape, and a run of binary
// stream data that happened to spell "/ModDate (" would be caught by the length
// check below rather than quietly rewritten.
const DATE_RE = /(\/(?:CreationDate|ModDate)\s*\()([^)\\]*)(\))/g;

// The trailer's file identifier, both halves. Chromium emits no /ID today
// (checked against the committee PDFs), but the first half of an
// /ID is conventionally random per run, so a Chromium upgrade that starts
// writing one would put the non-determinism straight back. Rewriting it from a
// digest of the document means that arrives as a no-op instead of a regression.
const ID_RE = /(\/ID\s*\[\s*<)([0-9A-Fa-f]*)(>\s*<)([0-9A-Fa-f]*)(>\s*\])/;

/** A PDF date string (ISO 32000-1 §7.9.4) at midnight UTC on `isoDate`.
 *  Midnight, not a time of day: the document's revision date is a fact about
 *  the document, and a time would only be a fact about the machine. */
export function pdfDateStamp(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    throw new Error(`pdfDateStamp needs a YYYY-MM-DD date, got ${JSON.stringify(isoDate)}.`);
  }
  return `D:${isoDate.replaceAll('-', '')}000000+00'00'`;
}

/** Rewrite `contents` so nothing in it derives from the current clock.
 *  Exported for the tests; the generators use `pinPdfDates`. */
export function pinPdfClock(
  contents: string,
  isoDate: string,
  what = 'the PDF',
): { contents: string; dates: number; id: boolean } {
  const stamp = pdfDateStamp(isoDate);

  let dates = 0;
  const withDates = contents.replace(
    DATE_RE,
    (_whole, open: string, value: string, close: string) => {
      if (value.length !== stamp.length) {
        throw new Error(
          `${what}: cannot pin ${open.trim()} — the writer emitted a ${value.length}-character ` +
            `date ${JSON.stringify(value)} and the fixed stamp is ${stamp.length} characters. ` +
            `Patching a different length would corrupt the xref offsets. Update pdfDateStamp() ` +
            `in scripts/lib/pdf-dates.ts to match the new format.`,
        );
      }
      dates += 1;
      return `${open}${stamp}${close}`;
    },
  );

  if (dates === 0) {
    throw new Error(
      `${what}: found no /CreationDate or /ModDate to pin. Either the PDF writer has changed ` +
        `where it puts them, or it now compresses the Info dictionary. Until this is fixed the ` +
        `file is not reproducible, so the build stops rather than tracking a moving binary.`,
    );
  }

  if (!ID_RE.test(withDates)) return { contents: withDates, dates, id: false };

  // Derive the identifier from the document itself, with the identifier blanked
  // out, so the digest is a function of the content and nothing else.
  const blank = (_w: string, a: string, f: string, b: string, s: string, c: string) =>
    `${a}${'0'.repeat(f.length)}${b}${'0'.repeat(s.length)}${c}`;
  const digest = createHash('sha256')
    .update(Buffer.from(withDates.replace(ID_RE, blank), 'latin1'))
    .digest('hex')
    .toUpperCase();
  const fill = (n: number) => digest.repeat(Math.ceil(n / digest.length) || 1).slice(0, n);

  return {
    contents: withDates.replace(
      ID_RE,
      (_w, a: string, f: string, b: string, s: string, c: string) =>
        `${a}${fill(f.length)}${b}${fill(s.length)}${c}`,
    ),
    dates,
    id: true,
  };
}

/** Pin the clock out of the PDF at `pdfPath`, in place. */
export async function pinPdfDates(pdfPath: string, isoDate: string): Promise<void> {
  // latin1 is a byte-for-byte round trip, so the binary streams either side of
  // the patch survive the decode and re-encode untouched.
  const before = await readFile(pdfPath);
  const { contents } = pinPdfClock(before.toString('latin1'), isoDate, pdfPath);
  const after = Buffer.from(contents, 'latin1');
  if (after.length !== before.length) {
    throw new Error(
      `${pdfPath}: pinning the dates changed the file length. That would corrupt it.`,
    );
  }
  await writeFile(pdfPath, after);
}
