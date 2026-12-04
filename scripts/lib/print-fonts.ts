// The faces the committee PDFs print in, as a `@font-face` block the generators
// paste into their template's {{FONT_FACE}} slot.
//
// 🛑 THIS EXISTS BECAUSE A PDF PRINTED OFFLINE WOULD BE A DIFFERENT DOCUMENT.
// Fonts pulled from Google at print time, as the site once did, over a
// system-stack fallback, mean the same commit rebuilt on a machine that cannot
// reach Google, or reaches it slowly, prints in different faces and produces a
// wholly different file, and the PDFs are tracked, so that lands in git as an
// edit to a document the committee has already read.
// tests/unit/pdf-determinism.test.ts builds twice and compares byte for byte.
//
// Everything is now local and NOTHING HERE MAY FETCH. A missing file is a build
// failure rather than a silent fallback, because a silent fallback is the whole
// defect: Chromium renders a plainer page and says nothing, and a session
// commits the result without knowing the document changed.
//
// Provenance: the TTFs are the static instances Google Fonts itself serves —
// fetched once from fonts.gstatic.com (Inter Tight v9, JetBrains Mono v24) so
// the printed pages stay as close as they can to what Rev A of the brief was
// printed from. All three families are SIL Open Font License 1.1; the licence
// text sits beside them in public/fonts.
//
// These are NOT the site's faces since 14 Oct 2026: the documents keep the ones
// they were typeset in, and print-brand.ts names them after the site's palette
// (PRINT_FONT_STACKS says why).
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// From import.meta.url rather than Bun's import.meta.dir: the generators run
// under Bun, but the tests that read these rules run under vitest on Node, where
// import.meta.dir is undefined and the path would silently resolve to nonsense.
const FONT_DIR = resolve(fileURLToPath(import.meta.url), '../../../public/fonts');

// Normal weights only. The brief sets a few words in <em>, which Chromium
// slants synthetically; shipping real italics would change
// more of the page than taking the network out of it does.
const FACES: ReadonlyArray<{ family: string; weight: number; file: string }> = [
  { family: 'Source Serif 4', weight: 400, file: 'SourceSerif4-Regular.ttf' },
  { family: 'Source Serif 4', weight: 600, file: 'SourceSerif4-Semibold.ttf' },
  { family: 'Inter Tight', weight: 400, file: 'InterTight-Regular.ttf' },
  { family: 'Inter Tight', weight: 500, file: 'InterTight-Medium.ttf' },
  { family: 'Inter Tight', weight: 600, file: 'InterTight-SemiBold.ttf' },
  { family: 'JetBrains Mono', weight: 400, file: 'JetBrainsMono-Regular.ttf' },
  { family: 'JetBrains Mono', weight: 500, file: 'JetBrainsMono-Medium.ttf' },
];

/** The `@font-face` rules for a committee PDF, over `file://`. Throws rather
 *  than let a face fall back to the system stack, which is how a rebuild came to
 *  produce a different document. */
export async function printFontFace(): Promise<string> {
  const missing: string[] = [];
  for (const { file } of FACES) {
    await access(resolve(FONT_DIR, file)).catch(() => void missing.push(file));
  }
  if (missing.length) {
    throw new Error(
      `Missing print fonts in ${FONT_DIR}: ${missing.join(', ')}.\n` +
        `  These PDFs are tracked, and printing without a face silently swaps in a ` +
        `system stack and changes the document. Restore the files rather than ` +
        `printing a fallback.`,
    );
  }

  return FACES.map(
    ({ family, weight, file }) => `@font-face {
  font-family: "${family}"; font-style: normal; font-weight: ${weight};
  src: url("${pathToFileURL(resolve(FONT_DIR, file)).href}") format("truetype");
}`,
  ).join('\n');
}
