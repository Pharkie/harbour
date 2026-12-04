import { describe, expect, it } from "vitest";

import { checkArticlePdf, normaliseTitle, refusals, titlesAgree, type ArticlePdfFacts } from "../../src/lib/article-pdf-checks.js";

// Does an uploaded PDF match the article it is meant to replace, and is it whole?
//
// The titles below are real ones from Existential Analysis 37.2 rather than
// "Test Article", because the checks are about the shapes real titles take —
// subtitles after a colon, an em dash, a running head that is the title cut
// short. A fixture of invented strings would agree with the code by construction
// and prove nothing.
const REAL_TITLES = [
  "Psychophobia: how does it come into our practice and how might we reduce its impact?",
  "The time of exercise and the ethics of acceleration: a temporal-philosophical reconsideration",
  "Eschatology and existential psychotherapy: an inquiry into the Überwelt",
];

const body = (chars: number) => "The paper proceeds as follows. ".repeat(Math.ceil(chars / 31)).slice(0, chars);

const facts = (over: Partial<ArticlePdfFacts> = {}): ArticlePdfFacts => ({
  extractedTitle: REAL_TITLES[0]!,
  text: `${REAL_TITLES[0]}\n\n${body(4000)}\n\nReferences\n\nCohn, H. (1997) Existential Thought and Therapeutic Practice.`,
  referenceCount: 24,
  pageCount: 18,
  ...over,
});

const expected = (over = {}) => ({
  title: REAL_TITLES[0]!,
  expectedPages: 18,
  currentReferenceCount: 24,
  ...over,
});

describe("normaliseTitle", () => {
  it("ignores case, punctuation and accents", () => {
    expect(normaliseTitle("Eschatology and existential psychotherapy: an inquiry into the Überwelt")).toBe(
      "eschatology and existential psychotherapy an inquiry into the uberwelt",
    );
  });
});

describe("titlesAgree", () => {
  it("accepts the same title punctuated differently", () => {
    expect(titlesAgree(REAL_TITLES[0]!.replace(/[:?]/g, ""), REAL_TITLES[0]!)).toBe(true);
    // An em dash where the printed issue has a colon: same title, and the
    // shorter form is a prefix of the longer, which is the running-head case
    // below. The substring rule is deliberate and this is it working.
    expect(titlesAgree("Psychophobia — how does it come into our practice?", REAL_TITLES[0]!)).toBe(true);
  });

  it("accepts a running head that is the title cut short", () => {
    expect(titlesAgree("Psychophobia", REAL_TITLES[0]!)).toBe(true);
  });

  it("rejects a different article", () => {
    expect(titlesAgree(REAL_TITLES[1]!, REAL_TITLES[0]!)).toBe(false);
  });

  it("never agrees with nothing", () => {
    expect(titlesAgree("", REAL_TITLES[0]!)).toBe(false);
  });
});

describe("checkArticlePdf", () => {
  it("passes a PDF that is the right article and complete", () => {
    expect(checkArticlePdf(facts(), expected())).toEqual([]);
  });

  it("REFUSES a PDF of a different article", () => {
    const out = checkArticlePdf(facts({ extractedTitle: REAL_TITLES[1]! }), expected());
    expect(refusals(out)).toHaveLength(1);
    // The message must name both titles — "does not match" leaves the person
    // guessing which file they picked.
    expect(out[0]!.message).toContain(REAL_TITLES[1]!);
    expect(out[0]!.message).toContain(REAL_TITLES[0]!);
  });

  it("REFUSES a PDF with almost no text, which is what a scan looks like", () => {
    const out = checkArticlePdf(facts({ text: "Existential Analysis 37.2" }), expected());
    expect(refusals(out)).toHaveLength(1);
    expect(out[0]!.message).toMatch(/scan|too little/i);
  });

  it("warns when the references are missing entirely", () => {
    const out = checkArticlePdf(facts({ text: `${REAL_TITLES[0]}\n\n${body(4000)}` }), expected());
    expect(refusals(out)).toHaveLength(0);
    expect(out.some((c) => /No references section/.test(c.message))).toBe(true);
  });

  it("warns when the references are nowhere near the end, so pages are missing", () => {
    // References early, then a great deal more text: the PDF has been cut and
    // re-joined, or it is two articles.
    const out = checkArticlePdf(
      facts({ text: `${REAL_TITLES[0]}\n\nReferences\n\nCohn, H. (1997)\n\n${body(9000)}` }),
      expected(),
    );
    expect(out.some((c) => /missing its final pages/.test(c.message))).toBe(true);
  });

  it("warns when the reference count collapses", () => {
    const out = checkArticlePdf(facts({ referenceCount: 0 }), expected({ currentReferenceCount: 24 }));
    expect(out.some((c) => /24 references and this PDF produced none/.test(c.message))).toBe(true);
  });

  it("does not nag when the article never had references", () => {
    const out = checkArticlePdf(facts({ referenceCount: 0 }), expected({ currentReferenceCount: 0 }));
    expect(out.some((c) => /references/i.test(c.message) && /current version/.test(c.message))).toBe(false);
  });

  it("warns, but does not refuse, when the length has changed a lot", () => {
    const out = checkArticlePdf(facts({ pageCount: 30 }), expected({ expectedPages: 18 }));
    expect(refusals(out)).toHaveLength(0);
    expect(out.some((c) => /30 pages/.test(c.message))).toBe(true);
  });

  it("accepts a title with no readable heading, but says so", () => {
    const out = checkArticlePdf(facts({ extractedTitle: null }), expected());
    expect(refusals(out)).toHaveLength(0);
    expect(out[0]!.message).toMatch(/No title could be read/);
  });
});

// Adding an article from its PDF creates the record FIRST, so that the pipeline
// has somewhere to work, and names it after the uploaded file. That placeholder
// is about to be overwritten by the title read out of the PDF — so checking the
// PDF against it is checking it against a string the system invented, and every
// correct upload would be refused for disagreeing with a filename.
describe("a title the system chose, not a person", () => {
  const filenameTitle = expected({ title: "37 2 mohammadi", titleIsProvisional: true });

  it("does not refuse a PDF for disagreeing with a placeholder", () => {
    const out = checkArticlePdf(facts(), filenameTitle);
    expect(refusals(out)).toHaveLength(0);
    expect(out.some((c) => /37 2 mohammadi/.test(c.message))).toBe(false);
  });

  it("says nothing about the title at all, rather than warning every time", () => {
    // A warning here would fire on EVERY PDF-first add, which is what this
    // file's own header calls the fastest way to teach an office to ignore
    // the warnings. Silence is the point, not leniency.
    const out = checkArticlePdf(facts({ extractedTitle: null }), filenameTitle);
    expect(out.some((c) => /title/i.test(c.message))).toBe(false);
  });

  it("still refuses a PDF that is too short to be an article", () => {
    // The other checks are about the FILE and every one of them still applies —
    // this must not become a way of skipping the real guards.
    const out = checkArticlePdf(facts({ text: "Cover sheet" }), filenameTitle);
    expect(refusals(out).some((c) => /too little for an article/.test(c.message))).toBe(true);
  });

  it("still checks the title when a person typed it", () => {
    const out = checkArticlePdf(facts(), expected({ title: "A completely different paper" }));
    expect(refusals(out)).toHaveLength(1);
  });
});
