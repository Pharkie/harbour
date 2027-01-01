/**
 * Does this PDF look like the article it is meant to be, and is it whole?
 *
 * Run against the text the pipeline extracts, not against the PDF itself, so it
 * lives here as pure logic and can be tested without Python or a file.
 *
 * 🛑 FEED IT THE RAW OR POST HTML, NEVER THE GALLEY. pipe4 lifts the references
 * out of the galley into the JATS <ref-list>, so the galley contains no
 * "References" heading at all. Checking the galley would warn "no references
 * section" on every single rebuild, which is the fastest way to teach an
 * office to ignore the warnings.
 *
 * 🛑 THE POINT IS TO REFUSE, LOUDLY AND SPECIFICALLY. The model is
 * `derive_toc.py`, which does not shrug and produce a thin answer when a PDF is
 * the wrong shape — it names what is wrong ("no CONTENTS page in the first 10
 * pages, so this does not look like an issue of the journal"). A
 * rebuild that quietly replaces an article's whole text with the wrong article,
 * or with half of the right one, is worse than one that stops: the reader gets a
 * confident, complete-looking page that is not the paper of record.
 *
 * Nothing here is a similarity score. Every check answers a question somebody
 * could check by eye against the printed issue.
 */

export type CheckLevel = "refuse" | "warn";

export type PdfCheck = {
  level: CheckLevel;
  /** Shown as-is. A sentence a person can act on, not a code. */
  message: string;
};

export type ArticlePdfFacts = {
  /** The heading the extractor found on the first page, if any. */
  extractedTitle: string | null;
  /** Plain text of the whole extracted article. */
  text: string;
  /** How many references the citation stage found. */
  referenceCount: number;
  pageCount: number;
};

export type ExpectedArticle = {
  title: string;
  /** Pages the article occupies in the printed issue, if known. */
  expectedPages: number | null;
  /** How many references the article currently has. */
  currentReferenceCount: number;
  /**
   * The article is empty, so this PDF is its first content rather than a
   * correction. Only changes what the title mismatch is CALLED — a message
   * about "the article being replaced" is untrue on a first publication, and
   * this is the one check whose message names the operation.
   */
  isAddition?: boolean;
  /**
   * `title` is a placeholder the system chose, not something a person typed.
   *
   * 🛑 SKIPS THE TITLE CHECK ENTIRELY, and that is the only correct answer.
   * When an article is added PDF-first the record exists only to give the
   * pipeline somewhere to work, and its title is about to be overwritten by the
   * one read out of the file — so there is nothing to compare against and any
   * verdict would be about a string the system invented. Refusing on it would
   * block every correct upload; warning on it would fire every time, which the
   * header of this file calls the fastest way to teach an office to ignore the
   * warnings. The office checks the derived title on the next screen instead,
   * which is a person reading it against the printed page — a better check than
   * this one ever was.
   */
  titleIsProvisional?: boolean;
};

/** Loose comparison: case, punctuation, accents and runs of space do not count. */
export function normaliseTitle(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Do two titles agree? Exact after normalising, or one wholly contains the
 * other — a running head is often the title truncated, and a PDF's first line is
 * often the title plus a subtitle.
 */
export function titlesAgree(a: string, b: string): boolean {
  const x = normaliseTitle(a);
  const y = normaliseTitle(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

/** A references section at the END is how you know the article is not truncated. */
const REFERENCE_HEADINGS = /\b(references|bibliography|works cited)\b/i;

/** Text this short is a cover sheet or a failed extraction, not an article. */
const MIN_ARTICLE_CHARS = 1500;

/**
 * The last N characters, where a references heading ought to appear. Generous,
 * because back matter varies: acknowledgements, author bios and notes can all sit
 * after the references.
 */
const TAIL_FRACTION = 0.4;

export function checkArticlePdf(facts: ArticlePdfFacts, expected: ExpectedArticle): PdfCheck[] {
  const checks: PdfCheck[] = [];

  // ── Is it the right article? ──────────────────────────────────────────────
  // Nothing to check it against when the expected title is a placeholder. The
  // rest of the checks below are about the FILE — how much text, whether it has
  // references, how many pages — and every one of them still applies.
  if (expected.titleIsProvisional) {
    // no title check
  } else if (!facts.extractedTitle) {
    checks.push({
      level: "warn",
      message: `No title could be read from the first page, so it cannot be checked against "${expected.title}". Compare it against the printed issue before confirming.`,
    });
  } else if (!titlesAgree(facts.extractedTitle, expected.title)) {
    checks.push({
      level: "refuse",
      message: `This PDF starts with "${facts.extractedTitle}", but ${
        expected.isAddition ? "this article is" : "the article being replaced is"
      } "${expected.title}". If this is the right file, the article's title needs correcting first.`,
    });
  }

  // ── Is it whole? ──────────────────────────────────────────────────────────
  if (facts.text.trim().length < MIN_ARTICLE_CHARS) {
    checks.push({
      level: "refuse",
      message: `Only ${facts.text.trim().length} characters of text came out of this PDF, which is too little for an article. It is probably a scan, or the wrong file.`,
    });
  } else {
    const tail = facts.text.slice(Math.floor(facts.text.length * (1 - TAIL_FRACTION)));
    if (!REFERENCE_HEADINGS.test(tail)) {
      checks.push({
        level: "warn",
        message: REFERENCE_HEADINGS.test(facts.text)
          ? "The references appear well before the end, so this PDF may be missing its final pages."
          : "No references section was found. If this article has one, the PDF may be incomplete.",
      });
    }
  }

  // ── Does it match what is already there? ──────────────────────────────────
  // A reference count that collapses is the signature of a truncated PDF or a
  // failed citation pass, and it is invisible on the page.
  if (expected.currentReferenceCount > 0 && facts.referenceCount === 0) {
    checks.push({
      level: "warn",
      message: `The current version has ${expected.currentReferenceCount} references and this PDF produced none. Check the end of the PDF before confirming.`,
    });
  } else if (expected.currentReferenceCount >= 5 && facts.referenceCount < expected.currentReferenceCount / 2) {
    checks.push({
      level: "warn",
      message: `This PDF produced ${facts.referenceCount} references where the current version has ${expected.currentReferenceCount}.`,
    });
  }

  if (expected.expectedPages != null && facts.pageCount > 0) {
    const diff = Math.abs(facts.pageCount - expected.expectedPages);
    if (diff >= 3) {
      checks.push({
        level: "warn",
        message: `This PDF is ${facts.pageCount} pages; the article runs to ${expected.expectedPages} in the issue. A correction that changes the length is normal — check it is the whole article.`,
      });
    }
  }

  return checks;
}

/** The title, however the PDF breaks it across lines. A review's "Book
 *  Review:" is Harbour's filing, not always print's. */
const joined = (s: string): string => normaliseTitle(s).replace(/ /g, "");
const titleOnPages = (title: string, pages: readonly string[]): boolean => pages.some((p) => joined(p).includes(joined(title.replace(/^book review:\s*/i, ""))));

/**
 * The same checks on a PDF that replaces the article's PDF alone, from its text
 * page by page: no title is classified by its font here, so the title is looked
 * for on the first two pages, and not finding it warns rather than refuses.
 * The references are not read, so they are not counted.
 */
export function checkReplacementPdf(pages: readonly string[], expected: { title: string; expectedPages: number | null }): PdfCheck[] {
  const checks = checkArticlePdf(
    { extractedTitle: null, text: pages.join("\n"), referenceCount: 0, pageCount: pages.length },
    { title: expected.title, titleIsProvisional: true, expectedPages: expected.expectedPages, currentReferenceCount: 0 },
  );
  if (titleOnPages(expected.title, pages.slice(0, 2))) return checks;
  return [{ level: "warn", message: `The title "${expected.title}" is not on this PDF's first two pages, so it may be another article's.` }, ...checks];
}

/** A refusal stops the rebuild; a warning is for the person to weigh. */
export function refusals(checks: PdfCheck[]): PdfCheck[] {
  return checks.filter((c) => c.level === "refuse");
}
