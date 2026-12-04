import { describe, expect, it } from "vitest";
import * as fsMod from "node:fs";
import { readFileSync } from "node:fs";
import * as urlMod from "node:url";
import { fileURLToPath } from "node:url";

// A webhook that the CSRF origin check rejects fails SILENTLY: the provider gets a
// 403, retries a few times, gives up, and the integration simply never fires. No
// error surfaces in Harbour until somebody notices a delivery that never landed.
//
// It only bites form-posting providers (the origin check ignores JSON), so whether a
// given webhook works depends on the vendor's content-type — Zoom posts JSON and
// would pass by luck, not design. Listing them all removes the luck.
//
// So: every webhook route in the codebase must be exempt from the origin check.
// The list below is hand-kept for the named providers; extension webhooks ARE
// discovered from the filesystem below, and each is also required to
// authenticate itself — the origin exemption is granted structurally to
// /api/ext/*/webhook, so an ext webhook without its own secret check would be
// open to any cross-site POST.

const middleware = readFileSync(fileURLToPath(new URL("../../src/lib/origin-check.ts", import.meta.url)), "utf8");

/** The exempt set + the `/api/ext/<key>/webhook` convention pattern. */
function isExempt(path: string): boolean {
  const listed = middleware.includes(`"${path}"`);
  const extConvention = /^\/api\/ext\/[a-z0-9-]+\/webhook$/.test(path) && middleware.includes("EXT_WEBHOOK");
  return listed || extConvention;
}

describe("webhook routes are exempt from the CSRF origin check", () => {
  // Provider webhooks: no Origin header, often form-encoded or text/plain, and each
  // authenticates itself (HMAC, or a URL secret where the vendor doesn't sign).
  const WEBHOOKS = ["/api/email/events", "/api/stripe/webhook", "/api/zoom/events", "/api/ext/mailchimp/webhook"];

  for (const path of WEBHOOKS) {
    it(`${path} is exempt`, () => {
      expect(isExempt(path)).toBe(true);
    });
  }

  it("still blocks an ordinary API path", () => {
    // The exemption must be narrow — a blanket bypass would remove the protection.
    expect(isExempt("/api/campaigns")).toBe(false);
    expect(isExempt("/api/ext/mailchimp/settings")).toBe(false);
  });
});

describe("extension webhooks are discovered and self-authenticating", () => {
  // The /api/ext/<key>/webhook convention gets its CSRF exemption structurally, so
  // the counterpart obligation — authenticate yourself — must hold for every file
  // matching the convention, including ones added after this test was written.
  const { readdirSync, existsSync } = fsMod;
  const { fileURLToPath: toPath } = urlMod;
  const extDir = toPath(new URL("../../src/pages/api/ext", import.meta.url));
  const keys = existsSync(extDir) ? readdirSync(extDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];

  it("finds at least the mailchimp webhook", () => {
    expect(keys).toContain("mailchimp");
  });

  for (const key of keys) {
    const file = `${extDir}/${key}/webhook.ts`;
    it(`/api/ext/${key}/webhook exists, is exempt by convention, and checks a secret`, () => {
      expect(existsSync(file)).toBe(true);
      expect(isExempt(`/api/ext/${key}/webhook`)).toBe(true);
      const src = fsMod.readFileSync(file, "utf8");
      // Crude but load-bearing: the handler must compare SOMETHING secret-shaped.
      expect(/webhookSecret|signature|hmac/i.test(src)).toBe(true);
      expect(src).toContain("403");
    });
  }
});
