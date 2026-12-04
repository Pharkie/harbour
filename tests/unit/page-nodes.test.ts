import { describe, expect, it } from "vitest";

import { sanitizePageHtml } from "../../src/lib/html-sanitize";
import { splitPageBody } from "../../src/lib/page-body";
import { figureKindsInBody, imageIdsInBody, withImageAlts } from "../../src/lib/page-nodes";

/**
 * What the RENDERER has to look up before it can serve a body: which pictures
 * it names, which live numbers it quotes, and the description each picture
 * should carry.
 */

const id = "6d3f6f2e-4b0e-4a7a-9b1f-2a4c8f0d1e22";
const figure = `<figure><img src="/api/website/image/${id}" alt=""><figcaption>Bow</figcaption></figure>`;

describe("a body is still readable after it has been stored", () => {
  it("keeps every placed thing through the sanitiser", () => {
    // If the sanitiser changes the markup, the renderer stops finding what it
    // needs and the page renders a hole.
    const stored = sanitizePageHtml(
      [
        figure,
        "<aside data-callout><p>Applications close in March.</p></aside>",
        '<div data-block="documents" data-folder="06330e89-4aaa-4ac6-a4e1-c5a40467717d"></div>',
        '<div data-block="embed" data-embed="mailing-list"></div>',
      ].join("\n"),
    );
    expect(imageIdsInBody(stored)).toEqual([id]);
    expect(stored).toContain("data-callout");
    expect(splitPageBody(stored).map((s) => s.kind)).toEqual(["html", "documents", "embed"]);
  });
});

describe("which pictures and numbers a body names", () => {
  it("names each picture once, however often it appears", () => {
    expect(imageIdsInBody(`${figure}${figure}`)).toEqual([id]);
  });

  it("counts nothing for a page of plain prose", () => {
    expect(figureKindsInBody("<p>Just words.</p>")).toEqual([]);
  });

  it("names only the numbers the prose actually quotes", () => {
    expect(figureKindsInBody('<p><span data-figure="activeMembers"></span> members.</p>')).toEqual(["activeMembers"]);
  });
});

describe("a picture's description", () => {
  it("comes from the image record when the page did not write one", () => {
    // 🛑 THE POINT OF THE WHOLE ARRANGEMENT: the description lives with the
    // image, so re-using a picture cannot ship it undescribed and correcting it
    // once corrects every page that shows it.
    expect(withImageAlts(figure, new Map([[id, "Kingsley Hall"]]))).toContain('alt="Kingsley Hall"');
  });

  it("is the page's own when the page overrode it", () => {
    const own = `<figure><img src="/api/website/image/${id}" alt="The hall from the road"></figure>`;
    expect(withImageAlts(own, new Map([[id, "Kingsley Hall"]]))).toContain('alt="The hall from the road"');
  });

  it("is escaped, rather than ending the attribute it sits in", () => {
    expect(withImageAlts(figure, new Map([[id, 'A sign reading "Open"']]))).toContain('alt="A sign reading &quot;Open&quot;"');
  });
});

describe("a picture that is not there any more", () => {
  it("🛑 takes its whole figure with it", () => {
    // A restored old version can name a picture that was legitimately deleted
    // since. An <img> whose file is gone is a broken image on a live page, and
    // its caption without it is a caption about nothing.
    expect(withImageAlts(`<p>Before</p>${figure}<p>After</p>`, new Map())).toBe("<p>Before</p><p>After</p>");
  });

  it("goes even when the address has no id at all", () => {
    // An image node saved before anybody chose a picture. Nothing beats broken.
    expect(withImageAlts('<figure><img src="/api/website/image/" alt=""></figure>', new Map())).toBe("");
  });

  it("but a picture from somewhere else is left alone", () => {
    const remote = '<p><img src="https://example.org/cat.jpg" alt="A cat"></p>';
    expect(withImageAlts(remote, new Map())).toBe(remote);
  });
});
