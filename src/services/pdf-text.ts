import { extractText, getDocumentProxy } from "unpdf";

/**
 * Read the text layer out of a PDF.
 *
 * Used by the archive indexing script, which puts the 26
 * newsletter back issues into the archive search, by the seed, and by
 * the integrity checks in Add an issue's Publish step
 * (`services/journal-upload-checks.ts`), a staff dry run made once per build.
 * Nothing on a page render calls this and nothing should: extracting a 36-page
 * magazine takes tenths of a second and produces ~150 KB.
 *
 * 🛑 NO OCR, AND NONE IS NEEDED. All 26 issues are born-digital — professionally
 * designed magazine layouts exported to PDF, never scanned — and every one has a
 * real text layer. the newsletter archive notes records the same for
 * the cover pages. An issue that came back with almost nothing would be a scan,
 * and `looksLikeTextLayer` is what notices.
 *
 * 🛑 WHY unpdf AND NOT pdftotext OR PyMuPDF: the constraint is the container.
 *
 *  · `pdftotext` (poppler) is not in the app image (`oven/bun` on Alpine), and
 *    the indexer must run THERE: it needs DATABASE_URL and the R2 credentials
 *    to read the PDFs out of storage and write the rows. Adding poppler to the runtime image would put
 *    a C PDF parser next to every credential Harbour holds, for a batch job.
 *  · PyMuPDF is pinned in `scripts/pipeline/`, which is a SEPARATE container on
 *    purpose. `Dockerfile.pipeline` gives the reason in as many words: that
 *    container "parses an UPLOADED PDF with a library that has a real CVE
 *    history… Putting Python in the app image would put that parser in the same
 *    process as every credential Harbour has." Reaching for it from the app
 *    would be reaching across that line.
 *  · `unpdf` is pdf.js repackaged with no native dependencies, so it runs in
 *    the image that already ships. Its text matches pdftotext's except in
 *    whitespace, which a `tsvector` does not see.
 *
 * 🛑 IT RETURNS THE PAGES SEPARATELY AND DOES NOT JOIN THEM. `hc_issue_page`
 * stores one row per page, so a joined string would have to be split again —
 * and splitting extracted text back into pages is guesswork, because a page
 * break leaves no mark that a paragraph break does not. Keeping them apart also
 * keeps the seam honest: concatenating would fuse the last word of one page to
 * the first of the next and index a token that is in neither.
 *
 * An empty string is a real answer, not a failure: a full-page advertisement or
 * photograph has no text layer of its own. Those pages are kept, so a caller
 * counting them gets the issue's page count.
 */
export type PdfText = { pages: string[] };

export async function extractPdfText(bytes: Uint8Array, limits?: PdfLimits): Promise<PdfText> {
  const pdf = await getDocumentProxy(bytes);
  if (limits) return { pages: await pagesWithin(pdf, limits) };
  const { totalPages, text } = await extractText(pdf, { mergePages: false });
  const pages = (Array.isArray(text) ? text : [text]).map((p) => p ?? "");
  // 🛑 LENGTH IS TAKEN FROM `totalPages`, NOT FROM THE ARRAY. They should agree,
  // but the page count is what the row will report and what `#page=N` will index
  // into, so it comes from the document rather than from however many strings
  // the extractor happened to produce. A short array is padded with the empty
  // pages it stands for; a long one is impossible and would be truncated.
  while (pages.length < totalPages) pages.push("");
  return { pages: pages.slice(0, totalPages) };
}

/** For a file somebody has just sent: a few kilobytes can inflate into
 *  gigabytes of text, so reading stops at the limit rather than after it. */
export type PdfLimits = { maxPages: number; maxChars: number };

export class PdfTooLargeError extends Error {}

async function pagesWithin(pdf: Awaited<ReturnType<typeof getDocumentProxy>>, { maxPages, maxChars }: PdfLimits): Promise<string[]> {
  if (pdf.numPages > maxPages) throw new PdfTooLargeError("pages");
  const pages: string[] = [];
  let chars = 0;
  // One page at a time, and each page as a stream: `extractText` reads every
  // page at once and holds all of it before anything can be counted.
  for (let n = 1; n <= pdf.numPages; n++) {
    const reader = (await pdf.getPage(n)).streamTextContent().getReader();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const item of value.items) {
        if (!("str" in item)) continue;
        const piece = item.str + (item.hasEOL ? "\n" : "");
        text += piece;
        chars += piece.length;
      }
      if (chars > maxChars) {
        await reader.cancel(new Error("too much text")).catch(() => {});
        throw new PdfTooLargeError("text");
      }
    }
    pages.push(text);
  }
  return pages;
}

/** Every page run together, for callers that only want the words — the
 *  character counts an indexer reports, and the unit tests. Newline-joined for
 *  the seam reason above. */
export const allText = ({ pages }: PdfText): string => pages.join("\n");

/**
 * Is what came back from a PDF actually a text layer?
 *
 * A scanned issue parses perfectly happily and yields a handful of characters
 * of stray furniture, which would then be indexed as an issue that matches
 * almost nothing — a silent hole in the archive rather than a failure. The
 * threshold is per PAGE and deliberately low: the thinnest real issue averages
 * 3,690 characters a page, so 200 separates "born-digital" from "a picture of
 * a page" by more than an order of magnitude without being tuned to this
 * archive's typography.
 */
export const MIN_CHARS_PER_PAGE = 200;

export const looksLikeTextLayer = (extracted: PdfText): boolean =>
  extracted.pages.length > 0 && allText(extracted).length / extracted.pages.length >= MIN_CHARS_PER_PAGE;
