/**
 * The integrity sweep's per-article checks, run on ONE issue as it is added
 * (Add an issue, the Publish step). The sweep (`scripts/dev/journal-integrity-sweep.ts`)
 * runs the same detectors over the whole archive; this is the subset that needs
 * nothing but the issue itself: no Crossref, no source JATS, no corpus.
 *
 * Findings are candidates, never proof: the screen lists them and publishing
 * stays open. Pure, so each rule is tested on synthetic text
 * (`tests/unit/journal-upload-checks.test.ts`).
 */
import {
  DOUBLED_MIN_EXCESS,
  WORD_RATIO_HIGH,
  WORD_RATIO_LOW,
  alignedSpan,
  authorVariantGroups,
  brokenHyphenation,
  cleanPdfText,
  containsPhrase,
  doubledText,
  encodingHits,
  endsLikeSentence,
  htmlToText,
  lookalikeLetters,
  mainBody,
  missingPassages,
  normName,
  oddAuthorName,
  pageNumberParagraphs,
  pageTurnBreaks,
  repeatedLines,
  runningHeadLeaks,
  shingles,
  words,
} from "./journal-integrity.js";

export type UploadArticle = {
  order: number;
  title: string;
  subtitle: string | null;
  authors: string[];
  abstract: string | null;
  bodyHtml: string | null;
  references: string[];
  section: string | null;
  firstPage: number | null;
  lastPage: number | null;
  /** The PDF galley's text layer, one string per page; null when there is no PDF. */
  pdfPages: string[] | null;
};

export type UploadFinding = { check: string; sample: string };

/** Shared 12-word runs between two bodies of one issue before one runs into the other (the sweep's 8b). */
const SHARED_SHINGLE = 12;
const SHARED_MIN = 30;
const SAMPLE_CHARS = 120;

const ENCODING_NAMES: Record<string, string> = {
  mojibake: "Garbled characters",
  "replacement character": "Character that will not display",
  "private-use glyph": "Unknown glyph",
  "ligature glyph": "Joined letters (fi, fl) as one character",
  "control character": "Hidden control character",
  "soft hyphen": "Hidden hyphen",
};

const clip = (s: string): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > SAMPLE_CHARS ? `${t.slice(0, SAMPLE_CHARS - 1)}…` : t;
};

/** A sample of folded words ("i want to suggest") as the text has it ("I want to suggest"), when it can be found. */
function asWritten(text: string, sample: string): string {
  const ws = sample.split(" ").filter(Boolean);
  if (!ws.length) return sample;
  const re = new RegExp(ws.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^\\p{L}\\p{N}]+"), "iu");
  return re.exec(text)?.[0] ?? sample;
}

/** Where a paragraph was split at a page turn, as the words either side: "could say / aloud that". */
function pageTurnSamples(html: string): string[] {
  return [...mainBody(html).matchAll(/([^<>]{0,80}[\p{Ll},;]) ?<\/p>\s*<p>(\p{Ll}[^<>]{0,60})/gu)].map(
    (m) => `${m[1]!.trim().split(/\s+/).slice(-5).join(" ")} / ${m[2]!.trim().split(/\s+/).slice(0, 4).join(" ")}`,
  );
}

/** Findings per article, keyed on running order. A clean article has no key. */
export function uploadFindings(articles: readonly UploadArticle[], issue: { volume: number | null; number: number | null }): Map<number, UploadFinding[]> {
  const out = new Map<number, UploadFinding[]>();
  const push = (a: UploadArticle, check: string, sample = ""): void => {
    const list = out.get(a.order) ?? [];
    // One line per check: the first sample is enough to find it.
    if (!list.some((f) => f.check === check)) list.push({ check, sample: clip(sample) });
    out.set(a.order, list);
  };

  // The issue's own words, Harbour's and print's: what the hyphenation check calls a real word.
  const vocab = new Map<string, number>();
  const count = (text: string): void => {
    for (const w of words(text)) vocab.set(w, (vocab.get(w) ?? 0) + 1);
  };
  for (const a of articles) {
    count(htmlToText(a.bodyHtml ?? ""));
    if (a.pdfPages) count(cleanPdfText(a.pdfPages.join("\f")));
  }

  for (const a of articles) {
    const html = a.bodyHtml ?? "";
    const body = htmlToText(html);
    const own = htmlToText(mainBody(html));
    const refs = a.references.join("\n");

    // ── Completeness against the PDF's text layer (the sweep's check 3) ──────
    if (a.pdfPages) {
      const raw = a.pdfPages.join("\f");
      const clean = cleanPdfText(raw, { runningHeads: repeatedLines(raw) });
      const all = words(clean);
      const h = words([a.title, a.subtitle ?? "", a.authors.join(" "), a.abstract ?? "", body, refs].join("\n"));
      const span = all.length >= 50 ? alignedSpan(all, h) : null;
      if (all.length < 50) push(a, "The PDF has no readable text");
      else if (!span) push(a, "Text does not match the PDF");
      else {
        const p = all.slice(span.start, span.end);
        const ratio = h.length / p.length;
        if (ratio < WORD_RATIO_LOW) push(a, "Fewer words than the PDF", `${h.length} words here, ${p.length} in the PDF`);
        if (ratio > WORD_RATIO_HIGH) push(a, "More words than the PDF", `${h.length} words here, ${p.length} in the PDF`);
        const missing = missingPassages(p, h);
        if (missing.length) push(a, "Passage in the PDF is missing here", asWritten(raw, missing.reduce((x, y) => (y.words > x.words ? y : x)).sample));
        const extra = missingPassages(words(body), all);
        if (extra.length) push(a, "Passage not in the PDF", asWritten(body, extra.reduce((x, y) => (y.words > x.words ? y : x)).sample));
        const bw = words(own);
        if (bw.length >= 60) {
          if (!containsPhrase(all, bw.slice(0, 10)) && !containsPhrase(all, bw.slice(10, 20))) push(a, "Opening not in the PDF", asWritten(own, bw.slice(0, 18).join(" ")));
          if (!containsPhrase(all, bw.slice(-10)) && !containsPhrase(all, bw.slice(-20, -10))) push(a, "Ending not in the PDF", asWritten(own, bw.slice(-18).join(" ")));
        }
        const doubled = doubledText(words([body, refs].join("\n")), p);
        if (doubled.excess >= DOUBLED_MIN_EXCESS) push(a, "Text appears twice", asWritten(body, doubled.sample));
        const abs = words(a.abstract ?? "");
        if (abs.length >= 20 && containsPhrase(words(body).slice(0, 400), abs.slice(0, 15))) push(a, "Abstract repeated in the text", asWritten(a.abstract ?? "", abs.slice(0, 15).join(" ")));
      }
      // An editorial signed in print whose signature is gone from the text (the sweep's check 9).
      if (a.section === "Editorial") {
        const tail = words(raw).slice(-60);
        const bodyTail = words(own).slice(-60);
        const dropped = a.authors.filter((n) => words(n).length >= 2 && containsPhrase(tail, words(n)) && !containsPhrase(bodyTail, words(n)));
        if (dropped.length) push(a, "Sign-off missing", dropped.join("; "));
      }
    }

    // ── Structure (the sweep's check 9) ───────────────────────────────────────
    if (pageTurnBreaks(html).length) push(a, "Paragraph split at a page turn", pageTurnSamples(html)[0]);
    const lastProse = own.split("\n").map((l) => l.trim()).filter((l) => l.split(/\s+/).length > 6 && !/@|www\.|https?:/.test(l)).pop() ?? "";
    if (words(own).length >= 50 && lastProse && !endsLikeSentence(lastProse)) push(a, "Ends mid-sentence", lastProse.slice(-80));
    const look = lookalikeLetters([a.title, a.abstract ?? "", own, refs].join("\n"));
    if (look.length) push(a, "Mixed alphabets in a word", look.slice(0, 5).join(", "));

    // ── Encoding and extraction (the sweep's check 5) ─────────────────────────
    for (const text of [a.title, a.subtitle ?? "", a.authors.join("; "), a.abstract ?? "", body, ...a.references]) {
      for (const hit of encodingHits(text)) push(a, ENCODING_NAMES[hit.kind] ?? "Odd character", hit.sample);
      const hy = brokenHyphenation(text, vocab);
      if (hy.length) push(a, "Word broken by a hyphen", hy.slice(0, 5).join(", "));
    }
    if (issue.volume != null && issue.number != null) {
      const leaks = runningHeadLeaks(body, issue.volume, issue.number);
      if (leaks.length) push(a, "Running head in the text", leaks[0]);
    }
    const pn = pageNumberParagraphs(body);
    if (pn.length) push(a, "Page number as a paragraph", pn.slice(0, 5).join(", "));
    const n = words(body).length;
    if (n < 50) push(a, n === 0 ? "No text" : "Almost no text", `${n} words`);

    // ── Page range ────────────────────────────────────────────────────────────
    if (a.firstPage == null || a.lastPage == null) push(a, "No page range");
    else if (a.lastPage < a.firstPage) push(a, "Last page before the first", `pp. ${a.firstPage}-${a.lastPage}`);
    else if (a.pdfPages && a.pdfPages.length !== a.lastPage - a.firstPage + 1) {
      push(a, "PDF pages differ from the page range", `pp. ${a.firstPage}-${a.lastPage}, PDF ${a.pdfPages.length} pages`);
    }

    // ── Authors ───────────────────────────────────────────────────────────────
    const seen = new Set<string>();
    for (const name of a.authors) {
      const key = normName(name);
      if (key && seen.has(key)) push(a, "Author listed twice", name);
      seen.add(key);
      const why = oddAuthorName(name);
      if (why) push(a, "Author name to check", `${name} (${why})`);
    }
  }

  // ── Across the issue ──────────────────────────────────────────────────────
  // Two Articles starting on one page (book reviews share pages; articles do not).
  const byPage = new Map<number, UploadArticle[]>();
  for (const a of articles) if (a.firstPage != null && a.section === "Articles") byPage.set(a.firstPage, [...(byPage.get(a.firstPage) ?? []), a]);
  for (const same of byPage.values()) {
    if (same.length < 2) continue;
    for (const a of same) push(a, "Starts on the same page as another article", same.filter((x) => x !== a).map((x) => x.title).join("; "));
  }

  // One body running into another (the sweep's 8b).
  const sets = articles.map((a) => new Set(shingles(words(htmlToText(mainBody(a.bodyHtml ?? ""))), SHARED_SHINGLE)));
  for (let i = 0; i < articles.length; i++) {
    for (let j = i + 1; j < articles.length; j++) {
      let common = 0;
      for (const s of sets[i]!) if (sets[j]!.has(s)) common++;
      if (common < SHARED_MIN) continue;
      const whole = common >= 0.8 * Math.min(sets[i]!.size, sets[j]!.size);
      const check = whole ? "Same text as another article" : "Runs into another article";
      push(articles[i]!, check, articles[j]!.title);
      push(articles[j]!, check, articles[i]!.title);
    }
  }

  // The same person written two ways within the issue.
  const counts = new Map<string, number>();
  for (const a of articles) for (const name of a.authors) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const g of authorVariantGroups(counts)) {
    const names = new Set(g.names.map((x) => x.name));
    for (const a of articles) if (a.authors.some((x) => names.has(x))) push(a, "Author named two ways in this issue", [...names].join("; "));
  }

  return out;
}
