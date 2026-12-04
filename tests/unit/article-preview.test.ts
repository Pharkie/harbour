import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { ARTICLE_PREVIEW_STYLE_HASH, articlePreviewHtml } from "../../src/services/article-preview.js";

describe("articlePreviewHtml", () => {
  it("renders title, subtitle, byline, abstract and body", () => {
    const out = articlePreviewHtml({
      title: "The mood of the clinic",
      subtitle: "On Stimmung",
      abstract: "A short abstract.",
      bodyHtml: "<p>Body paragraph.</p>",
      byline: "Tobias Fenwick",
      reviewedWork: null,
    });
    expect(out).toContain("<h1>The mood of the clinic</h1>");
    expect(out).toContain("On Stimmung");
    expect(out).toContain("Tobias Fenwick");
    expect(out).toContain("A short abstract.");
    expect(out).toContain("<p>Body paragraph.</p>");
  });

  it("escapes the title but passes body HTML through (sandboxed iframe renders it)", () => {
    const out = articlePreviewHtml({ title: "A & B <x>", bodyHtml: "<p>kept</p>" });
    expect(out).toContain("A &amp; B &lt;x&gt;");
    expect(out).toContain("<p>kept</p>");
  });

  it("shows the reviewed-work line only when present, and a placeholder for an empty body", () => {
    const withReview = articlePreviewHtml({ title: "Review", reviewedWork: { title: "Some Book", authors: "An Author" } });
    expect(withReview).toContain("Some Book");
    expect(withReview).toContain("An Author");
    const empty = articlePreviewHtml({ title: "Stub" });
    // The body is generated from the PDF, so the placeholder points at the PDF,
    // not at a "Full text (HTML)" upload.
    expect(empty).toContain("No text yet");
    expect(empty).toContain("Add the article's PDF");
    // 🛑 And it must not QUOTE a panel heading. "Replace the article" is the
    // wrong heading in the only state this placeholder appears in — an article
    // with no text, where the panel reads "Add the article's PDF".
    expect(empty).not.toContain("Replace the article");
  });

  // The preview frame runs under the admin page's CSP, which allows this one
  // style element by hash. A hash of anything but the served bytes is a preview
  // that renders unstyled in production and looks fine on the dev server.
  it("serves exactly one style element, and its hash is the one the admin page allows", () => {
    const out = articlePreviewHtml({ title: "Stub" });
    const styles = [...out.matchAll(/<style>([\s\S]*?)<\/style>/g)];
    expect(styles).toHaveLength(1);
    const served = `sha256-${createHash("sha256").update(styles[0]![1]!, "utf8").digest("base64")}`;
    expect(ARTICLE_PREVIEW_STYLE_HASH).toBe(served);
  });
});
