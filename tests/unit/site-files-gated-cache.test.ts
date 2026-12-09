import { describe, expect, it } from "vitest";

import { GATED_BRAND_FILES } from "../../src/lib/site-offline.js";
import { GATED_CACHE_CONTROL, siteFileResponse } from "../../src/services/site-files.js";

// The brand files behind the Signed-in only gate must never be stored by a
// shared cache: Cloudflare caches .svg and .png by extension, so a `public`
// answer to a signed-in visitor would be served to a signed-out one.
describe("the gated brand files' cache headers", () => {
  it("is private, not public, by constant", () => {
    expect(GATED_CACHE_CONTROL).toMatch(/\bprivate\b/);
    expect(GATED_CACHE_CONTROL).not.toMatch(/\bpublic\b/);
  });

  it("are private, never public, on every file the gate holds, and every one ships", async () => {
    // The public repo's brand.json lists none; an overlay lists its own, and
    // every one must be served (a listed file that answers 404 would pass nothing).
    for (const file of GATED_BRAND_FILES) {
      const res = await siteFileResponse(file);
      expect(res.status, `${file} is gated but not shipped`).toBe(200);
      const cc = res.headers.get("cache-control") ?? "";
      expect(cc, file).toMatch(/\bprivate\b/);
      expect(cc, file).not.toMatch(/\bpublic\b/);
    }
  });

  it("answers a file off the list 404", async () => {
    const res = await siteFileResponse("/brand/not-on-the-list.svg");
    expect(res.status).toBe(404);
  });
});
