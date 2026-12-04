import { describe, expect, it } from "vitest";

import { classifyHref, dedupe, isResolvablePageKey, linksInHtml, linksInMixed, linksInText, normalisePath, normaliseUrl, pageIdFromKey, trimTrailingPunctuation } from "../../src/lib/link-extract.js";

// Pulling links out of the four shapes the Society's content is stored in
// (docs/reports.md, "Broken links"). Each shape gets its own case because the
// scan is only as good as its worst reader, and a reader that silently found
// nothing would look exactly like a page with no links on it.

const UUID = "0192bc3e-4f5a-7b8c-9d0e-1f2a3b4c5d6e";

describe("classifyHref", () => {
  it("sorts an address by how it will have to be checked", () => {
    expect(classifyHref("https://example.org/a")).toEqual({ kind: "external", key: "https://example.org/a" });
    expect(classifyHref("/find-a-therapist")).toEqual({ kind: "path", key: "/find-a-therapist" });
  });

  it("🛑 drops what can never be checked rather than filing a permanent 'unchecked' row", () => {
    // A mailto row could only ever say "not checked", for ever, on every page —
    // furniture the office would learn to scroll past.
    expect(classifyHref("mailto:admin@example.org")).toBeNull();
    expect(classifyHref("tel:+442079460123")).toBeNull();
    expect(classifyHref("#section-two")).toBeNull();
    expect(classifyHref("")).toBeNull();
    expect(classifyHref("   ")).toBeNull();
    // Not fetchable as written and not resolvable as a path.
    expect(classifyHref("example.org")).toBeNull();
    expect(classifyHref("about.html")).toBeNull();
  });

  it("treats a protocol-relative address as external, because that is where it goes", () => {
    expect(classifyHref("//cdn.example.org/x.png")).toEqual({ kind: "external", key: "https://cdn.example.org/x.png" });
  });
});

describe("normalising", () => {
  it("gives one spelling per address, so nine pages linking to the same place are one row", () => {
    expect(normaliseUrl("https://EXAMPLE.org/a#top")).toBe("https://example.org/a");
    expect(normaliseUrl("https://example.org:443/a")).toBe("https://example.org/a");
  });

  it("keeps the path's case and query, because plenty of servers care about both", () => {
    expect(normaliseUrl("https://example.org/Docs?q=A")).toBe("https://example.org/Docs?q=A");
  });

  it("folds a trailing slash and a fragment on a path", () => {
    expect(normalisePath("/about/")).toBe("/about");
    expect(normalisePath("/about#team")).toBe("/about");
    expect(normalisePath("/")).toBe("/");
  });
});

describe("linksInHtml", () => {
  it("finds an ordinary anchor and keeps the words somebody clicks", () => {
    const found = linksInHtml('<p>See the <a href="https://ukcp.org.uk/register">UKCP register</a> for more.</p>', "Body");
    expect(found).toEqual([{ kind: "external", key: "https://ukcp.org.uk/register", context: "Body", excerpt: "UKCP register" }]);
  });

  it("🛑 reads the internal MARKER, not the href — the href is a placeholder", () => {
    // A stored internal link is `<a href="#" data-page-id="<uuid>">`; the real
    // address is swapped in at render time by withLiveLinks. Reading the href
    // would find "#" and conclude there was no link at all.
    const found = linksInHtml(`<p><a href="#" data-page-id="${UUID}">Read the constitution</a></p>`, "Body");
    expect(found).toEqual([{ kind: "page", key: `page:${UUID}`, context: "Body", excerpt: "Read the constitution" }]);
  });

  it("finds a button placeholder's own address and its label", () => {
    const html = '<div data-block="button" data-href="https://example.org/apply" data-label="Apply now" data-variant="primary"></div>';
    expect(linksInHtml(html, "Body")).toEqual([{ kind: "external", key: "https://example.org/apply", context: "Body · button", excerpt: "Apply now" }]);
  });

  it("decodes an escaped attribute — a label is prose and prose has ampersands in it", () => {
    const html = '<div data-block="button" data-href="https://example.org/a?x=1&amp;y=2" data-label="Events &amp; training"></div>';
    const [link] = linksInHtml(html, "Body");
    expect(link?.key).toBe("https://example.org/a?x=1&y=2");
    expect(link?.excerpt).toBe("Events & training");
  });

  it("takes an external image but leaves a stored one alone", () => {
    const html = '<p><img src="https://example.org/photo.jpg" alt="A photo"><img src="/api/site-files/abc" alt="Stored"></p>';
    expect(linksInHtml(html, "Body")).toEqual([{ kind: "external", key: "https://example.org/photo.jpg", context: "Body · image", excerpt: "A photo" }]);
  });

  it("strips nested markup out of the anchor text", () => {
    const found = linksInHtml('<a href="https://example.org"><strong>Bold</strong> and <em>italic</em></a>', "Body");
    expect(found[0]?.excerpt).toBe("Bold and italic");
  });
});

describe("bare URLs in prose", () => {
  it("🛑 finds an address with no anchor round it — the 149 imported events have none", () => {
    const found = linksInText("Book at https://example.org/tickets or call us.", "Description");
    expect(found).toEqual([{ kind: "external", key: "https://example.org/tickets", context: "Description", excerpt: "https://example.org/tickets" }]);
  });

  it("does not swallow the full stop that ends the sentence", () => {
    // `https://example.org.` is a real, different host with a trailing dot, and
    // it answers nothing — a false "broken link" from a working sentence.
    const [link] = linksInText("See https://example.org.", "Body");
    expect(link?.key).toBe("https://example.org/");
    expect(trimTrailingPunctuation("https://example.org.")).toBe("https://example.org");
  });

  it("keeps a bracket that belongs to the address, and drops one that does not", () => {
    // A real address and a real citation. A `<=` in this rule would strip the
    // bracket, turning a working link into a 404.
    expect(trimTrailingPunctuation("https://en.wikipedia.org/wiki/Dasein_(philosophy)")).toBe("https://en.wikipedia.org/wiki/Dasein_(philosophy)");
    // What the bare-URL scan actually captures from "(see https://example.org)":
    // the opening bracket is not part of the match, so the closer is unbalanced.
    expect(trimTrailingPunctuation("https://example.org)")).toBe("https://example.org");
  });

  it("finds the whole address when a sentence puts it in brackets", () => {
    const [link] = linksInText("The deed is at https://en.wikipedia.org/wiki/Dasein_(philosophy).", "Body");
    expect(link?.key).toBe("https://en.wikipedia.org/wiki/Dasein_(philosophy)");
  });
});

describe("linksInMixed", () => {
  const html = '<p>Book <a href="https://example.org/t">here</a>.</p>';
  const plain = "Book at https://example.org/t.";

  it("reads editor HTML as HTML", () => {
    expect(linksInMixed(html, true, "Description")).toEqual([{ kind: "external", key: "https://example.org/t", context: "Description", excerpt: "here" }]);
  });

  it("reads legacy WordPress text as text", () => {
    expect(linksInMixed(plain, false, "Description")).toEqual([{ kind: "external", key: "https://example.org/t", context: "Description", excerpt: "https://example.org/t" }]);
  });

  it("finds nothing in nothing", () => {
    expect(linksInMixed(null, true, "Description")).toEqual([]);
    expect(linksInMixed("", false, "Description")).toEqual([]);
  });
});

describe("the page-marker key", () => {
  it("round-trips a real uuid", () => {
    expect(pageIdFromKey(`page:${UUID}`)).toBe(UUID);
    expect(isResolvablePageKey(`page:${UUID}`)).toBe(true);
  });

  it("🛑 a surviving `page:<slug>` marker can never resolve, so it is not resolvable", () => {
    // withLiveLinks ignores anything that is not 36 characters, so the href
    // stays "#" and the link goes nowhere WITHOUT ever 404ing — a dead link
    // that does not announce itself, which only this report can find.
    expect(isResolvablePageKey("page:page:constitution")).toBe(false);
    expect(isResolvablePageKey("page:constitution")).toBe(false);
  });
});

describe("dedupe", () => {
  it("collapses four links to the same place in the same block into one row to fix", () => {
    const links = [
      { kind: "external" as const, key: "https://example.org", context: "Body", excerpt: "first" },
      { kind: "external" as const, key: "https://example.org", context: "Body", excerpt: "second" },
    ];
    expect(dedupe(links)).toHaveLength(1);
    expect(dedupe(links)[0]?.excerpt).toBe("first");
  });

  it("keeps the same address in two different blocks — that really is two places to change", () => {
    const links = [
      { kind: "external" as const, key: "https://example.org", context: "Body", excerpt: "a" },
      { kind: "external" as const, key: "https://example.org", context: "Body · button", excerpt: "b" },
    ];
    expect(dedupe(links)).toHaveLength(2);
  });
});
