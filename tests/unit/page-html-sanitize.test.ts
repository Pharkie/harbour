import { describe, expect, it } from "vitest";

import { sanitizePageHtml } from "../../src/lib/html-sanitize.js";

// The Society's own page copy, which is NOT a third-party journal article.
// Every case here is run through the REAL module and its output asserted, so
// a claim about what the sanitiser keeps is checked against what it returns.

describe("sanitizePageHtml", () => {
  it("keeps the attributes a rates table is made of", () => {
    // /about/publications/advertising is rates, sizes and deadlines in tables,
    // and merged cells are the table. Stripping them on save is silent: the
    // editor goes on showing the correct version until the next reload.
    const html = '<table><tbody><tr><th colspan="2" scope="col">Rates</th></tr><tr><td rowspan="2">Full page</td><td>£80</td></tr></tbody></table>';
    expect(sanitizePageHtml(html)).toBe(html);
  });

  it("lets a numbered list resume at the right number", () => {
    // /constitution is 3,336 words of numbered clauses.
    expect(sanitizePageHtml('<ol start="5"><li>Five</li></ol>')).toBe('<ol start="5"><li>Five</li></ol>');
  });

  it("leaves an INTERNAL link alone — the Society is not a stranger to itself", () => {
    // rel="nofollow ugc" on the Society's own links tells search engines not to
    // follow its own site and calls its own copy user-generated, while the same
    // feature adds these pages to sitemap.xml so that they ARE crawled.
    const html = '<a href="/membership" data-page-id="7d06aeef-d1a2-48b0-9cb8-caeefc6bc1e3">Join</a>';
    expect(sanitizePageHtml(html)).toBe(html);
  });

  it("🛑 leaves the link the EDITOR actually writes alone — href=\"#\", target in data-page-id", () => {
    // The stored shape, taken off the migration rather than invented: an
    // internal link is `<a href="#" data-page-id="…">` and the renderer swaps
    // the href in. The test above passes an href of "/membership" AND an id, so
    // it passes on the href alone, while the real link, whose href is a
    // placeholder, is the one that must not get nofollow ugc.
    const html = '<a href="#" data-page-id="3a31cc0d-50d5-4ce7-9211-460958f950a5">Read the Society&apos;s history</a>';
    expect(sanitizePageHtml(html)).not.toContain("nofollow");
    expect(sanitizePageHtml(html)).toContain('data-page-id="3a31cc0d-50d5-4ce7-9211-460958f950a5"');
  });

  it("🛑 will not let a page id launder an OUTBOUND href", () => {
    // Carrying an id is not a promise the link stays on the site. This runs on
    // pasted HTML, and if the id fails to resolve the href is what the reader
    // follows — so an external address keeps its hardening whatever else the
    // tag claims.
    const out = sanitizePageHtml('<a href="https://evil.example" data-page-id="3a31cc0d-50d5-4ce7-9211-460958f950a5">x</a>');
    expect(out).toContain('rel="noopener nofollow ugc"');
    const blank = sanitizePageHtml('<a href="https://evil.example" target="_blank" data-page-id="3a31cc0d-50d5-4ce7-9211-460958f950a5">x</a>');
    expect(blank).toContain('rel="noopener nofollow ugc"');
    expect(blank).not.toContain("target");
  });

  it("keeps data-page-id, which is what makes an internal link follow its target", () => {
    expect(sanitizePageHtml('<a href="/x" data-page-id="abc">x</a>')).toContain('data-page-id="abc"');
  });

  it("hardens an OUTBOUND link", () => {
    expect(sanitizePageHtml('<a href="https://ukcp.org.uk">UKCP</a>')).toBe('<a href="https://ukcp.org.uk" rel="noopener nofollow ugc">UKCP</a>');
    expect(sanitizePageHtml('<a href="mailto:info@example.org">Email</a>')).toContain('rel="noopener nofollow ugc"');
  });

  it("🛑 opens every link in the same tab: a stored target is dropped", () => {
    // tests/unit/links-same-tab.test.ts has the editor's half.
    expect(sanitizePageHtml('<a href="https://x.example" target="_blank">x</a>')).toBe('<a href="https://x.example" rel="noopener nofollow ugc">x</a>');
    expect(sanitizePageHtml('<a href="/membership" target="_blank">Join</a>')).toBe('<a href="/membership">Join</a>');
  });

  it("treats a protocol-relative address as OUTBOUND and drops it", () => {
    // "//evil.example" starts with a slash and leaves the site entirely.
    const out = sanitizePageHtml('<a href="//evil.example/phish">click</a>');
    expect(out).not.toContain("evil.example");
    expect(out).toContain("nofollow");
  });

  it("strips the things a set:html sink cannot be allowed to carry", () => {
    expect(sanitizePageHtml("<p>ok</p><script>alert(1)</script>")).toBe("<p>ok</p>");
    expect(sanitizePageHtml('<a href="/x" onclick="alert(1)">x</a>')).toBe('<a href="/x">x</a>');
    expect(sanitizePageHtml('<a href="javascript:alert(1)">x</a>')).not.toContain("javascript:");
    expect(sanitizePageHtml('<p style="position:fixed">x</p>')).toBe("<p>x</p>");
    expect(sanitizePageHtml('<iframe src="https://evil.example"></iframe>')).toBe("");
  });

  it("keeps a picture's address, local or remote: unlike an article, the page is the Society's own", () => {
    expect(sanitizePageHtml('<img src="/api/website/images/hall.jpg" alt="The hall" />')).toBe('<img src="/api/website/images/hall.jpg" alt="The hall" />');
    expect(sanitizePageHtml('<img src="https://images.example.org/hall.jpg" alt="The hall" />')).toBe('<img src="https://images.example.org/hall.jpg" alt="The hall" />');
  });

  it("returns an empty string for nothing, so a block never renders a stray paragraph", () => {
    expect(sanitizePageHtml("")).toBe("");
    expect(sanitizePageHtml(null)).toBe("");
    expect(sanitizePageHtml("   ")).toBe("");
  });
});
