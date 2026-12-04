import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { parsePageContent } from "../../src/lib/site-blocks";

/**
 * PER-PAGE SEARCH DESCRIPTION — the whole path, pinned.
 *
 * The field, the admin input and the meta tag all exist. The path is pinned
 * here so nobody builds a second field beside the first, which would give the
 * Society two boxes, one of which does nothing.
 *
 * A field nobody reads is a box that does nothing, which is worse than no box
 * (docs/website-editing.md). So the test is the READ, at every step: stored →
 * parsed → passed to the layout → in the head. One side of each assertion is
 * the real file.
 */
describe("a page's search description", () => {
  it("survives being stored and read back", () => {
    const content = parsePageContent({ heading: "Bursary", description: "Help with training fees for students of existential therapy." });
    expect(content.description).toBe("Help with training fees for students of existential therapy.");
  });

  it("is empty rather than absent when nobody has written one", () => {
    // Empty is what makes the fallback work: the renderer passes `undefined`
    // for a blank one and the layout falls back to the lead, then to the
    // Society line. A missing key would be the same thing said less clearly.
    expect(parsePageContent({ heading: "Bursary" }).description).toBe("");
  });

  it("reaches the layout from the public page", () => {
    // The `|| undefined` is the fallback: an empty string would set an empty
    // meta description, which is worse than none — a search engine shows a
    // blank snippet rather than picking a sentence off the page.
    const page = readFileSync(new URL("../../src/components/site/EditablePage.astro", import.meta.url), "utf8");
    expect(page).toMatch(/description=\{page\.description \|\| undefined\}/);
  });

  it("becomes a meta description, and the social one too", () => {
    const layout = readFileSync(new URL("../../src/layouts/SiteLayout.astro", import.meta.url), "utf8");
    expect(layout).toMatch(/<meta name="description" content=\{description\}/);
    expect(layout).toMatch(/<meta property="og:description" content=\{description\}/);
  });

  it("falls back to the page's lead before the Society line", () => {
    const prose = readFileSync(new URL("../../src/layouts/ProseLayout.astro", import.meta.url), "utf8");
    expect(prose).toMatch(/description=\{description \?\? lead\}/);
  });
});
