import { describe, expect, it } from "vitest";

import { GATED_BRAND_FILES } from "../../src/lib/site-offline.js";
import { siteFileResponse } from "../../src/services/site-files.js";

// The brand files behind the Signed-in only gate must never be stored by a
// shared cache: Cloudflare caches .svg and .png by extension, so a `public`
// answer to a signed-in visitor would be served to a signed-out one.
describe("the gated brand files' cache headers", () => {
  it("are private, never public, on every file the gate holds", async () => {
    for (const file of GATED_BRAND_FILES) {
      const res = await siteFileResponse(file);
      if (res.status !== 200) continue; // a file the overlay does not ship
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
