// @vitest-environment happy-dom
import { generateHTML, generateJSON, getHTMLFromFragment, getSchema } from "@tiptap/core";
import { DOMParser as PMDOMParser } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";

import { clampListDepth } from "../../src/admin/page-nodes";
import { EDITOR_EXTENSIONS } from "../../src/admin/RichText";
import { sanitizePageHtml } from "../../src/lib/html-sanitize";
import { sameStoredBody } from "../../src/admin/rich-text-shared";
import { splitPageBody } from "../../src/lib/page-body";

/** Real-shaped folder ids. A documents list stores the folder's UUID, never its
 *  name, so renaming "Policies" cannot empty every page that lists it. */
const POLICIES = "06330e89-4aaa-4ac6-a4e1-c5a40467717d";
const ACCOUNTS = "5b0b7166-07ea-4b9d-b659-0511cf2215a2";

/**
 * 🛑 THE EDITOR MUST NOT REWRITE THE SOCIETY'S PAGES BEHIND ITS BACK.
 *
 * A page is one HTML body, and the editor re-serialises the WHOLE body on the
 * first keystroke. So if any node's `parseHTML` and `renderHTML` disagree by a
 * single attribute, opening a page and typing one character silently rewrites
 * it — and the difference is invisible on screen, because the editor is showing
 * you its own version of what it just read.
 *
 * Both sides of every assertion here are real: the input is the markup the
 * editor and the sanitiser actually produce, and the output comes from
 * the REAL extension list the admin loads, through tiptap's own parser and
 * serialiser. Nothing here describes the schema; it runs it.
 *
 * The DOM comes from happy-dom (the docblock above), because ProseMirror parses
 * HTML with a real `DOMParser` and there is no way to exercise the schema
 * without one. A hand-rolled fake would prove the fake works.
 */

/** Stored HTML → editor document → stored HTML, exactly as a save does it. */
const roundTrip = (html: string): string => generateHTML(generateJSON(html, EDITOR_EXTENSIONS), EDITOR_EXTENSIONS);

/** …and back through the sanitiser, which is what the column actually holds. */
const throughSave = (html: string): string => sanitizePageHtml(roundTrip(html));

describe("every placed node survives a round trip unchanged", () => {
  const cases: [string, string][] = [
    ["a documents list and the folder it lists", `<div data-block="documents" data-folder="${POLICIES}"></div>`],
    ["a second list, of another folder", `<div data-block="documents" data-folder="${ACCOUNTS}"></div>`],
    ["a form embed and which form it is", '<div data-block="embed" data-embed="donate-bursary"></div>'],
    ["a live number inside a sentence", '<p>We list <span data-figure="listedTherapists"></span> therapists.</p>'],
    ["a picture with a caption", '<figure><img src="/api/website/image/6d3f6f2e-4b0e-4a7a-9b1f-2a4c8f0d1e22" alt=""><figcaption>Kingsley Hall, 2013</figcaption></figure>'],
    ["a picture the page described itself", '<figure><img src="/api/website/image/6d3f6f2e-4b0e-4a7a-9b1f-2a4c8f0d1e22" alt="The hall from the road"></figure>'],
    ["a callout", '<aside data-callout=""><p>Applications close in March.</p></aside>'],
    // These carry SETTINGS, not just which-one-is-it, so
    // there is more that a parseHTML/renderHTML pair can disagree about — an
    // attribute written blank, a style normalised, a question that ends up both
    // in the summary and in the answer.
    ["a button pointing off the site", '<div data-block="button" data-label="Read the UKCP standards" data-href="https://www.psychotherapy.org.uk" data-variant="secondary"></div>'],
    [
      "a button pointing at a page, which follows it when it moves",
      '<div data-block="button" data-label="Join the Society" data-href="/membership" data-page-id="3d1a7b2c-9f8e-4d6a-b5c4-0e1f2a3b4c5d" data-variant="primary"></div>',
    ],
    ["a send-us-a-message form and the mailbox it writes to", '<div data-block="contact" data-recipient="membership"></div>'],
    ["an events teaser and how many it shows", '<div data-block="events" data-count="3"></div>'],
    ["a question and its answer", '<details data-faq=""><summary>What does membership cost?</summary><div><p>Rates are on the membership page.</p></div></details>'],
    [
      "two questions in a row, which is what an FAQ is",
      '<details data-faq=""><summary>When do you meet?</summary><div><p>Monthly.</p></div></details><details data-faq=""><summary>Where?</summary><div><p>London, and online.</p></div></details>',
    ],
  ];

  for (const [name, html] of cases) {
    it(name, () => {
      expect(roundTrip(html)).toBe(html);
      // A SECOND pass, because a stable-looking first one can hide a change the
      // sanitiser then normalises: what matters is that the page stops moving.
      expect(throughSave(throughSave(html))).toBe(throughSave(html));

      // 🛑 AND THE EDITOR HAS TO RECOGNISE ITS OWN WORK COMING BACK.
      //
      // Everything above compares the editor with the editor. The literals in
      // `cases` are what the editor EMITS (`data-faq=""`), not what the column
      // holds — the sanitiser writes an empty attribute bare (`data-faq`) — so
      // both sides of every assertion above come off the same head, which is
      // exactly the trap the reality-check rule names. With the two spellings,
      // `html !== serialise(editor)` is true the moment any save comes back, so
      // RichText would re-seed on every save and move a caret sitting at a node
      // boundary (the mechanism is set out below).
      //
      // The stored side is DERIVED here, never typed, and the guard the editor
      // actually runs is the thing asserted.
      const stored = sanitizePageHtml(roundTrip(html));
      expect(sameStoredBody(stored, roundTrip(stored)), `the editor re-seeds itself on ${name}: stored ${stored}`).toBe(true);
    });
  }

  it("🛑 still resolves to the SAME SEGMENTS after a save", () => {
    // Byte-stability is not enough on its own. The renderer does not read the
    // body, it reads what `splitPageBody` finds in it — so an attribute the
    // sanitiser strips leaves the element behind, the round trip still looks
    // clean, and the page renders a blank space where its list was. This is the
    // assertion that catches that, and it runs all three real things: the
    // schema, the sanitiser and the splitter.
    const body = [
      "<p>Before</p>",
      `<div data-block="documents" data-folder="${POLICIES}"></div>`,
      "<p>Between</p>",
      '<div data-block="embed" data-embed="mailing-list"></div>',
    ].join("\n");
    // Trimmed, because the editor normalises the newlines between the pieces
    // and that is not what is being asserted. What must not move is which
    // segments there are, in what order, and what each dynamic one resolves to.
    const trimmed = (html: string) =>
      splitPageBody(html).map((s) => (s.kind === "html" ? { kind: s.kind, html: s.html.trim() } : s));

    const before = trimmed(sanitizePageHtml(body));
    expect(before.map((s) => s.kind)).toEqual(["html", "documents", "html", "embed"]);
    expect(trimmed(throughSave(body))).toEqual(before);
  });

  it("🛑 recognises its own body coming back, though the sanitiser respells it", () => {
    // The mechanism behind the assertion in the loop above, stated once so the
    // next person does not have to infer it from a helper's name.
    //
    // Open a page with an FAQ on it, type one character, press Save. The PATCH
    // returns the stored body, `PageEditor` sets `body` from it, and RichText
    // compares that with what the editor is showing. Those two strings are NEVER
    // equal on such a page: the sanitiser writes an empty attribute bare and the
    // node view emits `=""`. So without the guard the editor re-seeds itself after
    // every save.
    //
    // 🛑 AND THE COST IS THE CARET, NOT THE DOM. Node views are reused (the same
    // element survives) and undo is unaffected, but `setContent` maps the
    // selection through a full-document replace, so a caret at a node boundary
    // lands in the wrong node: the end of the prose comes back inside the
    // question below. The guard is worth having for that alone.
    const html = '<details data-faq=""><summary>What does membership cost?</summary><div><p>Rates are on the membership page.</p></div></details>';
    const stored = sanitizePageHtml(roundTrip(html));
    const fromEditor = roundTrip(stored);

    // The two spellings, asserted rather than assumed — if these ever agree,
    // the guard below is passing for a reason that has nothing to do with it.
    expect(stored, "the sanitiser no longer writes an empty attribute bare").toContain("<details data-faq>");
    expect(fromEditor, "the node view no longer emits an empty attribute as =\"\"").toContain('<details data-faq=""');
    expect(stored, "the two serialisers agree now — this test is measuring nothing").not.toBe(fromEditor);

    // …and the same body, which is the only question the re-seed should ask.
    expect(sameStoredBody(stored, fromEditor)).toBe(true);
  });

  it("keeps a whole body in order, prose and placeholders alike", () => {
    // The real shape of /bursary: words, a donation form, more words, a list of
    // forms to download.
    const body =
      "<h2>Give</h2>" +
      "<p>The bursary pays for training.</p>" +
      '<div data-block="embed" data-embed="donate-bursary"></div>' +
      "<h2>Apply</h2>" +
      `<div data-block="documents" data-folder="${POLICIES}"></div>`;
    expect(roundTrip(body)).toBe(body);
  });
});

describe("what the editor refuses to take responsibility for", () => {
  it("does not claim a picture from somewhere else", () => {
    // Claiming it would turn a remote image into `/api/website/image/` and put a
    // broken picture on a live page. The figure is parsed as its contents.
    const out = roundTrip('<figure><img src="https://example.org/cat.jpg" alt="A cat"><figcaption>Not ours</figcaption></figure>');
    expect(out).not.toContain("/api/website/image/");
    expect(out).toContain("Not ours");
  });

  it("🛑 REFUSES a placeholder that still names a CATEGORY", () => {
    // A category is not a folder. Accepting it would mean the editor rendering
    // a list the public page cannot — `splitPageBody` applies the same rule on
    // the way out — so the page is visibly wrong in both places rather than
    // quietly wrong in one.
    expect(roundTrip('<div data-block="documents" data-category="policy"></div>')).not.toContain("policy");
  });

  it("drops a documents list pointing at something that is not a folder id", () => {
    expect(roundTrip('<div data-block="documents" data-folder="Policies"></div>')).not.toContain("Policies");
  });

  it("drops an embed nobody publishes", () => {
    expect(roundTrip('<div data-block="embed" data-embed="invented"></div>')).not.toContain("invented");
  });

  it("drops a live number nobody counts", () => {
    expect(roundTrip('<p>x<span data-figure="invented"></span>y</p>')).toBe("<p>xy</p>");
  });

  it("🛑 REFUSES a send-us-a-message form addressed to nobody", () => {
    // Same rule as the embed above and as `splitPageBody` on the way out: a
    // form that quietly writes to a different mailbox from the one the page
    // names is worse than a page visibly missing its form.
    expect(roundTrip('<div data-block="contact" data-recipient="chairman"></div>')).not.toContain("chairman");
  });

  it("🛑 NEVER LETS AN ADDRESS INTO A BUTTON PLACEHOLDER'S ATTRIBUTES UNCHECKED", () => {
    // The editor stores whatever was typed — refusing it here would lose the
    // rest of the button while somebody is still writing it, and the box says
    // so on screen. What must hold is that the RENDERER drops it, which is the
    // side that puts it in an href.
    const stored = throughSave('<div data-block="button" data-label="Click" data-href="javascript:alert(1)" data-variant="primary"></div>');
    expect(splitPageBody(stored)).toEqual([]);
  });
});

describe("the schema is a gate, not a suggestion", () => {
  it("normalises an underline away, because it reads as a broken link", () => {
    // Both halves of the decision: the mark is off in the editor AND `u` is
    // dropped from the page sanitiser, so neither route leaves one behind.
    expect(roundTrip("<p>An <u>underlined</u> word.</p>")).toBe("<p>An underlined word.</p>");
    expect(sanitizePageHtml("<p>An <u>underlined</u> word.</p>")).toBe("<p>An underlined word.</p>");
  });

  it("🛑 does not let a pasted <details> become an FAQ question", () => {
    // `data-faq` is what marks one of ours. A disclosure pasted from another
    // site has no styling here and no place in the schema, so it is parsed as
    // its contents — the words survive, the widget does not.
    const out = roundTrip("<details><summary>From somewhere else</summary><p>Body</p></details>");
    expect(out).not.toContain("<details");
    expect(out).toContain("From somewhere else");
    expect(out).toContain("Body");
  });

  it("flattens a pasted h1 and h4 into what the design has", () => {
    // h1 belongs to the page's own heading field; h4 is a depth no page here
    // has ever needed, and `.prose-page` does not style one.
    const out = roundTrip("<h1>Too big</h1><h4>Too deep</h4>");
    expect(out).not.toContain("<h1>");
    expect(out).not.toContain("<h4>");
  });

});

/**
 * The list cap, run on real ProseMirror nodes.
 *
 * It is a PASTE transform, not a load transform, on purpose: capping on load
 * would rewrite a page the Society already has, and the two ways a third level
 * is CREATED are a paste and the Tab key. So the test builds the document the
 * paste would have produced and puts it through the same function the plugin
 * calls.
 */
const schema = getSchema(EDITOR_EXTENSIONS);

const clampHtml = (html: string): string => {
  const body = new window.DOMParser().parseFromString(html, "text/html").body;
  const doc = PMDOMParser.fromSchema(schema).parse(body);
  return getHTMLFromFragment(clampListDepth(doc.content), schema);
};

describe("a pasted list is capped at two levels", () => {
  const deep = "<ul><li><p>One</p><ul><li><p>Two</p><ul><li><p>Three</p><ul><li><p>Four</p></li></ul></li></ul></li></ul></li></ul>";

  it("keeps every word", () => {
    // Losing an indent is recoverable; losing the Society's words is not. The
    // third level is FLATTENED INTO the second rather than dropped.
    const out = clampHtml(deep);
    for (const word of ["One", "Two", "Three", "Four"]) expect(out).toContain(word);
  });

  it("leaves no third level behind", () => {
    const out = clampHtml(deep);
    const deepest = out.split("<ul>").length - 1;
    // Two <ul> opens in the whole document means one nest, and no more.
    expect(deepest, out).toBe(2);
  });

  it("leaves a two-level list exactly as it was", () => {
    const fine = "<ul><li><p>One</p><ul><li><p>Two</p></li></ul></li></ul>";
    expect(clampHtml(fine)).toBe(fine);
  });
});
