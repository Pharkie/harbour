import { describe, expect, it } from "vitest";

import { descriptionToHtml, descriptionToText, headingsOnEventPage, isRichDescription } from "../../src/lib/event-description";
import { sanitizeRichTextHtml } from "../../src/lib/html-sanitize";

/**
 * The event description is ONE column in TWO formats, so these tests are about
 * the seam. The migration path is the part that has to be right: 149 live events
 * hold plain text with blank lines, and the failure this guards against is the
 * one that would be invisible — an editor that opens them as a single wall of
 * prose and stores that back on the first save.
 */
describe("event description — legacy plain text", () => {
  // Verbatim shape of the live rows in production: prose, blank lines between
  // paragraphs, no markup at all.
  const legacy = "The Society's annual conference returns on Saturday 7 November 2026.\n\nProgramme, speakers and pricing will be announced here.";

  it("is not mistaken for rich text", () => {
    expect(isRichDescription(legacy)).toBe(false);
  });

  it("keeps its paragraphs when it becomes HTML", () => {
    const html = descriptionToHtml(legacy);
    expect(html).toBe(
      "<p>The Society's annual conference returns on Saturday 7 November 2026.</p><p>Programme, speakers and pricing will be announced here.</p>",
    );
  });

  it("collapses a run of blank lines into one paragraph break", () => {
    // Live rows carry runs of three and four newlines; the empties between
    // paragraphs are dropped, not kept as empty paragraphs.
    expect(descriptionToHtml("One\n\n\n\nTwo")).toBe("<p>One</p><p>Two</p>");
  });

  it("reads Windows and old Mac line endings as newlines, as imported WordPress rows hold them", () => {
    expect(descriptionToHtml("One\r\n\r\nTwo\r\nline")).toBe("<p>One</p><p>Two<br>line</p>");
    expect(descriptionToHtml("One\r\rTwo\rline")).toBe("<p>One</p><p>Two<br>line</p>");
    expect(descriptionToHtml("One\r\n\nTwo\n\r\nThree\rline")).toBe("<p>One</p><p>Two</p><p>Three<br>line</p>");
    expect(descriptionToHtml("One\n\nTwo\nline")).toBe("<p>One</p><p>Two<br>line</p>");
    expect(descriptionToText("One\r\n\r\nTwo")).toBe("One\n\nTwo");
  });

  it("drops the blank-looking lines WordPress leaves between CRLF paragraphs", () => {
    // The shape a live imported row holds: a non-breaking space alone on a line.
    expect(descriptionToHtml("One\r\n\r\n\u00a0\r\n\r\nTwo\r\n\r\n \r\n\r\n\r\n\r\nThree")).toBe("<p>One</p><p>Two</p><p>Three</p>");
  });

  it("keeps a single newline as a line break rather than losing it", () => {
    // The public page's `whitespace-pre-line` behaviour: without the <br> an
    // address written over three lines becomes one line.
    expect(descriptionToHtml("Regent's University\nInner Circle\nLondon")).toBe("<p>Regent's University<br>Inner Circle<br>London</p>");
  });

  it("escapes markup typed as plain text instead of running it", () => {
    const html = descriptionToHtml('Under <20 places <script>alert(1)</script>');
    expect(html).toContain("&lt;20 places");
    expect(html).not.toContain("<script>");
    // And the render path's second pass leaves the escaping alone.
    expect(sanitizeRichTextHtml(html)).not.toContain("<script>");
  });

  it("passes through unchanged as plain text", () => {
    expect(descriptionToText(legacy)).toBe(legacy);
  });

  it("is left alone by a description that merely contains an angle bracket", () => {
    // The discriminator asks what the editor EMITS — a document always opens
    // with a block element — so prose that happens to contain a `<` stays prose.
    expect(isRichDescription("Members pay < £20 for this one")).toBe(false);
  });
});

describe("event description — editor HTML", () => {
  const rich = "<p>An evening on <strong>Kierkegaard</strong>.</p><h4>Agenda</h4><ul><li>Welcome</li><li>Readings</li></ul>";

  it("is recognised and passed through untouched", () => {
    expect(isRichDescription(rich)).toBe(true);
    expect(descriptionToHtml(rich)).toBe(rich);
  });

  it("downgrades to readable plain text for the .ics feed and the meta tag", () => {
    // Bullets on their own lines, paragraphs separated — not one run-on sentence.
    expect(descriptionToText(rich)).toBe("An evening on Kierkegaard.\n\nAgenda\n\nWelcome\nReadings");
  });

  it("decodes the entities the sanitiser writes", () => {
    expect(descriptionToText("<p>Tea &amp; biscuits, &quot;bring a friend&quot;</p>")).toBe('Tea & biscuits, "bring a friend"');
  });

  it("does not double-decode an escaped entity into a tag", () => {
    expect(descriptionToText("<p>&amp;lt;script&amp;gt;</p>")).toBe("&lt;script&gt;");
  });
});

describe("headingsOnEventPage", () => {
  it("prints the stored h4/h5 one rank up, under the page's h2", () => {
    // The event page's outline: h1 title, h2 "About this event", then the
    // description's own headings. Stored h4/h5 would skip h3.
    const stored = sanitizeRichTextHtml("<p>Intro</p><h4>Agenda</h4><h5>Morning</h5><p>Body</p>");
    expect(headingsOnEventPage(stored)).toBe("<p>Intro</p><h3>Agenda</h3><h4>Morning</h4><p>Body</p>");
  });

  it("leaves heading-like text alone", () => {
    // Text reaches here sanitised, so a `<` a writer typed is `&lt;`.
    const stored = sanitizeRichTextHtml("<p>Use &lt;h4&gt; for a heading</p>");
    expect(headingsOnEventPage(stored)).toBe(stored);
  });
});

describe("sanitizeRichTextHtml", () => {
  it("keeps the marks the editor offers", () => {
    const html = "<p><strong>Bold</strong> and <em>italic</em></p><h4>Heading</h4><h5>Sub</h5><ul><li>One</li></ul><ol><li>Two</li></ol>";
    expect(sanitizeRichTextHtml(html)).toBe(html);
  });

  it("drops the pictures and tables a paste from Word brings, because those are FIELDS", () => {
    // The event owns a promotional image, speakers and attachments as columns.
    // A picture in the prose is a second route to something that already has
    // one, and nothing that reads the record can see it.
    const cleaned = sanitizeRichTextHtml('<p>Before</p><img src="https://example.com/x.png"><table><tr><td>x</td></tr></table><p>After</p>');
    expect(cleaned).not.toContain("<img");
    expect(cleaned).not.toContain("<table");
    expect(cleaned).toContain("<p>Before</p>");
    expect(cleaned).toContain("<p>After</p>");
  });

  it("refuses h2 and h3, which would outrank the page's own section heading", () => {
    // 🛑 HEADING RANKS. The description is printed under
    // `<h2>About this event</h2>` and followed by `<h2>Speakers</h2>`, one rank
    // up (`headingsOnEventPage`), so a stored h3 would print as an h2, level
    // with Speakers instead of inside the text, and a stored h2 above that. The
    // editor writes h4/h5, and this list has to agree or a paste from a website
    // page brings an h2 that vanishes on save with nothing said.
    const cleaned = sanitizeRichTextHtml("<h2>Pasted from a page</h2><h3>And its sub</h3><p>Body</p>");
    expect(cleaned).not.toContain("<h2");
    expect(cleaned).not.toContain("<h3");
    // The WORDS survive — only the rank is dropped, so nobody loses their text.
    expect(cleaned).toContain("Pasted from a page");
    expect(cleaned).toContain("And its sub");
  });

  it("drops scripts and inline handlers", () => {
    const cleaned = sanitizeRichTextHtml('<p onclick="steal()">Hi</p><script>alert(1)</script>');
    expect(cleaned).toBe("<p>Hi</p>");
  });

  it("hardens an outbound link but not one to the Society's own site", () => {
    expect(sanitizeRichTextHtml('<p><a href="https://example.com">Away</a></p>')).toContain('rel="noopener nofollow ugc"');
    expect(sanitizeRichTextHtml('<p><a href="/membership">Join</a></p>')).not.toContain("nofollow");
  });

  it("refuses a javascript: address", () => {
    expect(sanitizeRichTextHtml('<p><a href="javascript:alert(1)">Tap</a></p>')).not.toContain("javascript:");
  });

  it("answers empty for nothing", () => {
    expect(sanitizeRichTextHtml(null)).toBe("");
    expect(descriptionToHtml("")).toBe("");
    expect(descriptionToText(undefined)).toBe("");
  });
});
