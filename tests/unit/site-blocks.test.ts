import { describe, expect, it } from "vitest";

import {
  inlineLinkIds,
  scrollableTables,
  withLiveLinks,
  TITLE_SUFFIX,
  browserTitle,
  hasUnpublishedChanges,
  isValidSlug,
  normaliseSlug,
  pageStatus,
  parsePageContent,
  type SitePageContent,
} from "../../src/lib/site-blocks.js";
import { ORG_NAME } from "../../src/lib/org.js";

// The page vocabulary. These are the rules the editor, the API and the public
// renderer all read from one module, so a page cannot mean one thing on save
// and another on render.

describe("parsePageContent", () => {
  it("drops the empty block list stored rows still carry, so it reports no change nobody made", () => {
    const stored = { title: "Aims", heading: "Aims", description: "", body: "<p>Aims.</p>", blocks: [] as never[] };
    const parsed = parsePageContent(stored);
    expect(parsed).not.toHaveProperty("blocks");
    const { blocks: _gone, ...saved } = stored;
    expect(hasUnpublishedChanges(saved, stored as unknown as SitePageContent)).toBe(false);
  });

  it("has no section label or intro line: a stored one is dropped, not carried", () => {
    const parsed = parsePageContent({ title: "Aims", kicker: "About", heading: "Aims", lead: "Our aims.", description: "", body: "<p>Aims.</p>" });
    expect(parsed).not.toHaveProperty("kicker");
    expect(parsed).not.toHaveProperty("lead");
    expect(parsed.body).toBe("<p>Aims.</p>");
  });

  it("survives junk", () => {
    expect(parsePageContent(null).body).toBe("");
    expect(parsePageContent({ body: 42 }).body).toBe("");
  });
});

describe("slugs", () => {
  it("strips slashes and case", () => {
    expect(normaliseSlug("/Constitution/")).toBe("constitution");
    expect(normaliseSlug("  about/History  ")).toBe("about/history");
  });

  it("accepts lower-case hyphenated segments, nested", () => {
    expect(isValidSlug("constitution")).toBe(true);
    expect(isValidSlug("about/publications/journal")).toBe(true);
    expect(isValidSlug("hans-cohn-bursary")).toBe(true);
  });

  it("refuses anything that isn't a clean path", () => {
    expect(isValidSlug("")).toBe(false);
    expect(isValidSlug("About")).toBe(false);
    expect(isValidSlug("a page")).toBe(false);
    expect(isValidSlug("trailing-")).toBe(false);
    expect(isValidSlug("double--hyphen")).toBe(false);
    expect(isValidSlug("sitemap.xml")).toBe(false);
    expect(isValidSlug("a/b/c/d/e")).toBe(false);
  });
});

describe("page status", () => {
  const content = (heading: string): SitePageContent => ({
    title: heading,
    heading,
    description: "",
    body: `<h2>${heading}</h2>`,
  });

  it("is a draft until it has been published", () => {
    expect(pageStatus(content("Aims"), null)).toBe("draft");
    expect(hasUnpublishedChanges(content("Aims"), null)).toBe(true);
  });

  it("is published when the two snapshots match", () => {
    const c = content("Aims");
    expect(pageStatus(c, parsePageContent(structuredClone(c)))).toBe("published");
  });

  it("reports unpublished changes when they diverge", () => {
    expect(pageStatus(content("Aims (revised)"), content("Aims"))).toBe("changed");
  });
});

describe("the four states", () => {
  const c = (heading: string): SitePageContent => ({ title: heading, heading, description: "", body: "" });

  it("tells 'we took this down' apart from 'we never put it up'", () => {
    // Both have nothing published; only one of them needs explaining.
    expect(pageStatus(c("Aims"), null, false)).toBe("draft");
    expect(pageStatus(c("Aims"), null, true)).toBe("offline");
  });

  it("says published only when the site matches the editor", () => {
    expect(pageStatus(c("Aims"), c("Aims"), true)).toBe("published");
    expect(pageStatus(c("Aims revised"), c("Aims"), true)).toBe("changed");
  });
});

describe("browser titles", () => {
  it("appends the Society's name so a page can't break the pattern", () => {
    expect(browserTitle({ title: "Quarterly Circular", heading: "x" })).toBe(`Quarterly Circular${TITLE_SUFFIX}`);
  });

  it("falls back to the page heading when no title is given", () => {
    expect(browserTitle({ title: "", heading: "Annual accounts" })).toBe(`Annual accounts${TITLE_SUFFIX}`);
  });

  it("is idempotent, so imported content doesn't carry the suffix twice", () => {
    // The imported pages carry the suffix baked into the string.
    const already = `Quarterly Circular${TITLE_SUFFIX}`;
    expect(browserTitle({ title: already, heading: "x" })).toBe(already);
  });

  it("never produces a bare suffix", () => {
    expect(browserTitle({ title: "", heading: "" })).toBe(ORG_NAME);
  });
});

describe("inline internal links", () => {
  const targets = new Map([["7d06aeef-d1a2-48b0-9cb8-caeefc6bc1e3", { slug: "supervision" }]]);
  const link = (href: string) =>
    `<p>See our <a href="${href}" data-page-id="7d06aeef-d1a2-48b0-9cb8-caeefc6bc1e3">guidance</a>.</p>`;

  it("rewrites the href to where the page is NOW", () => {
    // The whole "links follow pages" claim is this line.
    expect(withLiveLinks(link("/supervision-guidance"), targets)).toBe(link("/supervision"));
  });

  it("UNLINKS when the target is gone, instead of serving a stale 404", () => {
    // Failing open would keep the address the anchor was written with, and a
    // visitor would get a 404. The sentence survives; only the link goes.
    expect(withLiveLinks(link("/supervision-guidance"), new Map())).toBe("<p>See our guidance.</p>");
  });

  it("🛑 drops a paragraph that is NOTHING BUT a dead link", () => {
    // /about carries `<p><a>Read the Society's history</a></p>` as a call to
    // action and /about/history is hidden, so the words would render as plain
    // grey text between two working links — an instruction to click something
    // that is not there. The heading and the prose above it stand on their own;
    // the invitation is not true while the page is hidden.
    const cta = '<p><a href="#" data-page-id="7d06aeef-d1a2-48b0-9cb8-caeefc6bc1e3">Read the Society’s history</a></p>';
    expect(withLiveLinks(`<h2>Our history</h2>${cta}<p>Words.</p>`, new Map())).toBe("<h2>Our history</h2><p>Words.</p>");
    // Live, it is left exactly alone but for the address.
    expect(withLiveLinks(cta, targets)).toBe(cta.replace('href="#"', 'href="/supervision"'));
  });

  it("keeps a paragraph the dead link only PART of, and a list item either way", () => {
    // Unlinking is right inside running prose, and a list is a list of things:
    // losing one silently changes what the list says.
    expect(withLiveLinks(link("/old"), new Map())).toBe("<p>See our guidance.</p>");
    const item = '<ul><li><a href="#" data-page-id="11111111-2222-3333-4444-555555555555">Policies</a></li></ul>';
    expect(withLiveLinks(item, new Map())).toBe("<ul><li>Policies</li></ul>");
  });

  it("leaves an ordinary link alone", () => {
    const html = '<p><a href="https://ukcp.org.uk">UKCP</a></p>';
    expect(withLiveLinks(html, targets)).toBe(html);
  });

  it("handles several links in one block, including a dead one", () => {
    const html = `<p><a href="/old" data-page-id="7d06aeef-d1a2-48b0-9cb8-caeefc6bc1e3">one</a> and <a href="/gone" data-page-id="11111111-2222-3333-4444-555555555555">two</a></p>`;
    expect(withLiveLinks(html, targets)).toBe('<p><a href="/supervision" data-page-id="7d06aeef-d1a2-48b0-9cb8-caeefc6bc1e3">one</a> and two</p>');
  });

  it("collects the ids to resolve, ignoring anything malformed", () => {
    expect(inlineLinkIds(link("/x"))).toEqual(["7d06aeef-d1a2-48b0-9cb8-caeefc6bc1e3"]);
    expect(inlineLinkIds('<a data-page-id="not-a-uuid">x</a>')).toEqual([]);
    expect(inlineLinkIds("<p>no links</p>")).toEqual([]);
  });
});

describe("scrollableTables", () => {
  it("wraps a table rather than making the table itself a block", () => {
    // `display:block` on a <table> is what makes it scroll AND what strips its
    // semantics: rows, columns and headers stop being announced at all.
    expect(scrollableTables("<table><tr><td>x</td></tr></table>")).toBe(
      '<div class="prose-table"><table><tr><td>x</td></tr></table></div>',
    );
  });

  it("leaves HTML with no table untouched", () => {
    expect(scrollableTables("<p>hello</p>")).toBe("<p>hello</p>");
  });
});
