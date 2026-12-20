import { describe, expect, it, vi } from "vitest";

import { ojsSubmissionId, parseOjsArticleAddress } from "../../src/lib/ojs-article-urls.js";
import { resolveRedirect } from "../../src/lib/redirects.js";

// An example installation redirects unrecognised OJS journal URLs to its
// journal landing page. Exercise the fallback even without a real legacy map.
vi.mock("../../src/site/legacy-redirects.js", () => ({
  REDIRECTS: {},
  PATTERNS: [{ test: /^\/ea(?:\/|$)/, to: () => "/journal" }],
}));

// Which old OJS addresses the middleware looks up as an article. Anything this
// does not match falls through to lib/redirects.ts, unchanged.
describe("parseOjsArticleAddress", () => {
  it.each([
    ["/ea/article/view/9819", { ojsId: 9819, download: false }],
    ["/ea/article/view/9819/", { ojsId: 9819, download: false }],
    ["/ea/article/view/9819/41700", { ojsId: 9819, download: false }],
    ["/index.php/ea/article/view/9819", { ojsId: 9819, download: false }],
    ["/ea/article/download/9819/41700", { ojsId: 9819, download: true }],
    ["/ea/article/download/9819/41700/38102", { ojsId: 9819, download: true }],
    ["/index.php/ea/article/download/9819/41700", { ojsId: 9819, download: true }],
  ])("reads %s", (path, want) => {
    expect(parseOjsArticleAddress(path)).toEqual(want);
  });

  it.each([
    // Malformed or unknown shapes: left to the section-level map.
    "/ea/article/view/abc",
    "/ea/article/view/",
    "/ea/article/view/1234567890",
    "/ea/article/view/9819/41700/1/2",
    "/ea/article/edit/9819",
    "/ea/article",
    "/ea/issue/view/477",
    "/ea",
    "/xx/ea/article/view/9819",
    // Harbour's own routes are never matched.
    "/",
    "/journal",
    "/journal/some-article",
    "/journal/issues/ea-30-2",
    "/api/journal/galley/00000000-0000-0000-0000-000000000001",
    "/admin/journal",
    "/sign-in",
  ])("leaves %s alone", (path) => {
    expect(parseOjsArticleAddress(path)).toBeNull();
  });

  it("an unmatched OJS address still reaches the journal through the redirect map", () => {
    expect(resolveRedirect("/ea/article/view/abc")).toBe("/journal");
  });
});

describe("ojsSubmissionId", () => {
  it.each([
    ["ojs:sub:9832", 9832],
    ["ojs:sub:", null],
    ["ojs:sub:0", null],
    ["ojs:sub:12x", null],
    ["ojs:section:46", null],
    [null, null],
  ])("reads %s as %s", (ref, want) => {
    expect(ojsSubmissionId(ref)).toBe(want);
  });
});
