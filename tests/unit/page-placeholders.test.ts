import { describe, expect, it } from "vitest";

import { sanitizePageHtml } from "../../src/lib/html-sanitize";

/**
 * A page is one HTML body, and the things that cannot be text — a live
 * documents list, a donation form, a figure that counts something — live in it
 * as empty elements carrying a data attribute, resolved at render time.
 *
 * The whole design rests on those attributes surviving a save. If the sanitiser
 * strips one, the element remains as an empty div: the policies page renders a
 * blank space where its list was, the editor keeps showing the placeholder
 * until the next reload, and the person who made the edit cannot tell anything
 * happened.
 *
 * Assertions run the REAL sanitiser, not a description of it.
 */
describe("dynamic placeholders survive the page sanitiser", () => {
  it("keeps a documents list and its folder", () => {
    const out = sanitizePageHtml('<div data-block="documents" data-folder="756deb15-33cd-4706-aefd-f573e3bef34b"></div>');
    expect(out).toContain('data-block="documents"');
    expect(out).toContain('data-folder="756deb15-33cd-4706-aefd-f573e3bef34b"');
  });

  it("drops a data-category, which nothing resolves", () => {
    // Not an oversight. The renderer ignores it, so a page that still has one
    // is visibly missing its list rather than quietly showing the wrong folder,
    // and the attribute clears itself on the next save.
    expect(sanitizePageHtml('<div data-block="documents" data-category="policy"></div>')).not.toContain("data-category");
  });

  it("keeps a form embed and which form it is", () => {
    const out = sanitizePageHtml('<div data-block="embed" data-embed="donate-bursary"></div>');
    expect(out).toContain('data-embed="donate-bursary"');
  });

  it("keeps a live figure", () => {
    const out = sanitizePageHtml('<p>We list <span data-figure="listedTherapists"></span> therapists.</p>');
    expect(out).toContain('data-figure="listedTherapists"');
  });

  it("keeps a callout", () => {
    const out = sanitizePageHtml("<aside data-callout><p>Applications close in March.</p></aside>");
    expect(out).toContain("<aside");
    expect(out).toContain("data-callout");
    expect(out).toContain("Applications close in March.");
  });

  it("keeps a figure, its image and its caption", () => {
    const out = sanitizePageHtml('<figure><img src="/api/website/image/abc" alt="Kingsley Hall"><figcaption>Bow, 2013</figcaption></figure>');
    expect(out).toContain("<figure>");
    expect(out).toContain('alt="Kingsley Hall"');
    expect(out).toContain("<figcaption>Bow, 2013</figcaption>");
  });

  it("still drops a script, an event handler and a style attribute", () => {
    // Widening the allow-list is where a sanitiser stops sanitising. The body is
    // rendered with `set:html`, so this is the assertion that matters most.
    const out = sanitizePageHtml(
      '<div data-block="documents" data-folder="756deb15-33cd-4706-aefd-f573e3bef34b" onclick="steal()" style="position:fixed"></div><script>alert(1)</script>',
    );
    expect(out).not.toContain("script");
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("style");
    expect(out).toContain('data-block="documents"');
  });

  it("drops a data attribute nobody resolves, rather than letting it through on the nod", () => {
    // `*` would have allowed anything data-*. Named attributes mean a new
    // placeholder has to be added here deliberately.
    const out = sanitizePageHtml('<div data-block="documents" data-evil="x"></div>');
    expect(out).not.toContain("data-evil");
  });
});

/**
 * These placeholders carry SETTINGS — a button's words,
 * address and style; a form's recipient; a teaser's count — so the sanitiser
 * has more to strip and the failure is quieter: the element survives with half
 * its configuration, and the page renders something subtly wrong rather than
 * visibly missing.
 */
describe("the round-2 blocks survive the page sanitiser", () => {
  it("keeps a button's words, address, style and page id", () => {
    const out = sanitizePageHtml(
      '<div data-block="button" data-label="Join the Society" data-href="/membership" data-page-id="3d1a7b2c-9f8e-4d6a-b5c4-0e1f2a3b4c5d" data-variant="secondary"></div>',
    );
    expect(out).toContain('data-block="button"');
    expect(out).toContain('data-label="Join the Society"');
    expect(out).toContain('data-href="/membership"');
    expect(out).toContain('data-page-id="3d1a7b2c-9f8e-4d6a-b5c4-0e1f2a3b4c5d"');
    expect(out).toContain('data-variant="secondary"');
  });

  it("escapes a label rather than letting it end the attribute", () => {
    // A label is prose. `splitPageBody` decodes it back on the way out, and the
    // pair is what stops "Events & training" becoming markup or an entity on
    // the page.
    const out = sanitizePageHtml('<div data-block="button" data-label="Events &amp; training" data-href="/events" data-variant="primary"></div>');
    expect(out).toContain("&amp;");
    expect(out).not.toContain('data-label="Events & training"');
  });

  it("keeps which mailbox a send-us-a-message form writes to", () => {
    expect(sanitizePageHtml('<div data-block="contact" data-recipient="membership"></div>')).toContain('data-recipient="membership"');
  });

  it("keeps how many events a teaser shows", () => {
    expect(sanitizePageHtml('<div data-block="events" data-count="3"></div>')).toContain('data-count="3"');
  });

  it("keeps a question and its answer, and starts it closed", () => {
    const out = sanitizePageHtml('<details data-faq=""><summary>What does membership cost?</summary><div><p>Rates are on the membership page.</p></div></details>');
    expect(out).toContain("<details");
    expect(out).toContain("<summary>What does membership cost?</summary>");
    expect(out).toContain("Rates are on the membership page.");
    // `open` is not allowed: every question starts closed, so a list of them is
    // a list of questions rather than the whole FAQ shouted at once.
    expect(sanitizePageHtml('<details data-faq="" open><summary>Q</summary><div><p>A</p></div></details>')).not.toContain("open");
  });
});
