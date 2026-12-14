import { describe, expect, it } from "vitest";

import { GATED_BRAND_FILES, SITE_OFFLINE_CONSEQUENCE, siteModeOf, signedInOnlyExempt, siteOfflineExempt } from "../../src/lib/site-offline";

/**
 * The kill switch's one safety property, held here because the cost of getting
 * it wrong is that an administrator takes the site down and cannot get back to
 * the screen that puts it up — with the developer they could not reach being
 * the only remaining way in.
 */
describe("what the kill switch never covers", () => {
  it("🛑 leaves every route that gets somebody back IN", () => {
    // Each of these is load-bearing: /sign-in to authenticate, /admin for the
    // screen, /api/auth so the sign-in itself completes. The REST of /api is
    // deliberately NOT here: it would reach anonymous bookers and donors through
    // a hidden site. Staff reach it via the middleware's viewer check, which is
    // how the admin SPA keeps working.
    for (const path of ["/admin", "/admin/website", "/api/auth/login", "/sign-in", "/forgot-password", "/reset-password", "/two-factor"]) {
      expect(siteOfflineExempt(path), `${path} must stay reachable`).toBe(true);
    }
    // Provider callbacks settle things that already happened — money must land
    // even while the site is dark.
    for (const path of ["/api/stripe/webhook", "/api/email/events", "/api/zoom/events", "/api/health"]) {
      expect(siteOfflineExempt(path), `${path} must stay reachable`).toBe(true);
    }
  });

  it("🛑 the rest of /api is COVERED — a hidden site takes no bookings, donations or enquiries", () => {
    for (const path of ["/api/events/x/book", "/api/donate", "/api/directory/x/enquire", "/api/subscribe", "/api/website/sections"]) {
      expect(siteOfflineExempt(path), `${path} must go through the staff check`).toBe(false);
    }
  });

  it("covers the public site, including the pages the Society edits", () => {
    for (const path of ["/", "/about", "/about/history", "/find-a-therapist", "/events", "/journal", "/membership", "/contact", "/join"]) {
      expect(siteOfflineExempt(path), `${path} should go dark`).toBe(false);
    }
  });

  it("🛑 matches on a SEGMENT, so a public path cannot inherit an exemption", () => {
    // "/administrators" starts with "/admin" and "/signup" with "/sign", so a
    // bare startsWith would quietly leave public pages serving while the screen
    // says the site is off: the control lying, which is the thing
    // site-sections.ts exists to avoid.
    expect(siteOfflineExempt("/administrators")).toBe(false);
    expect(siteOfflineExempt("/signup")).toBe(false);
    expect(siteOfflineExempt("/api-terms")).toBe(false);
    expect(siteOfflineExempt("/admin-guide")).toBe(false);
  });

  it("keeps the assets the admin needs to render as itself", () => {
    expect(siteOfflineExempt("/_astro/index.abc123.js")).toBe(true);
    expect(siteOfflineExempt("/favicon.ico")).toBe(true);
  });
});

describe("what the Society is told before it throws the switch", () => {
  it("names the scope and the cost, and does not reassure", () => {
    expect(SITE_OFFLINE_CONSEQUENCE.length).toBeGreaterThan(1);
    const all = SITE_OFFLINE_CONSEQUENCE.join(" ").toLowerCase();
    // The two things that decide it: what goes, and what stops being possible.
    expect(all).toContain("holding message");
    expect(all).toMatch(/join|book|donate/);
    // "You can put it back at any time" answers a question nobody asked. It must
    // not appear here.
    expect(all).not.toContain("at any time");
  });
});

describe("signed-in only: what a signed-out visitor may still reach", () => {
  it("🛑 matches on a SEGMENT and on the decoded path, so no public page inherits a door", () => {
    for (const path of ["/welcomes", "/privacy-notice", "/termsx", "/events/x/feedback/more", "/events/feedback", "/emails", "/proposals", "/api/welcome", "/api/events/x/book"]) {
      expect(signedInOnlyExempt(path), `${path} must be gated`).toBe(false);
    }
    expect(signedInOnlyExempt("/%77elcome/abc")).toBe(true);
    expect(signedInOnlyExempt("/events/x/%66eedback")).toBe(true);
  });

  it("lets a key's preview and upload links through, their tokens their authority, and nothing beside them", () => {
    expect(signedInOnlyExempt("/agent-preview/abc")).toBe(true);
    expect(signedInOnlyExempt("/agent-preview/abc/image/00000000-0000-0000-0000-000000000001")).toBe(true);
    expect(signedInOnlyExempt("/api/agent-upload/abc")).toBe(true);
    for (const path of ["/agent-preview", "/agent-preview/abc/more", "/agent-preview/abc/image", "/agent-preview/abc/image/x/y", "/api/agent-upload", "/api/agent-upload/abc/more", "/agent-previews/abc"]) {
      expect(signedInOnlyExempt(path), `${path} must be gated`).toBe(false);
    }
  });

  it("🛑 gates the new mark's files, by the same list the build leaves out of the static files", async () => {
    const { GATED_BRAND_FILES: built } = await import("../../src/integrations/site-public.mjs");
    expect([...built].sort()).toEqual([...GATED_BRAND_FILES].sort());
    // Each gated file, bare, with a trailing slash, and with its first letter
    // percent-encoded. The example installation gates none; a branded
    // installation gates its mark's files, and the composed run checks those.
    for (const file of GATED_BRAND_FILES) {
      const encoded = `/%${file.charCodeAt(1).toString(16)}${file.slice(2)}`;
      for (const path of [file, `${file}/`, encoded]) expect(signedInOnlyExempt(path), `${path} must be gated`).toBe(false);
    }
    // The current logo's files stay open, and so does the email mark.
    for (const path of ["/brand/sea-logo-current.png", "/brand/sea-icon-current-32.png", "/email-mark.png"]) expect(signedInOnlyExempt(path), `${path} stays open`).toBe(true);
  });

  it("reads Offline over Signed-in only, and Public when neither is set", () => {
    expect(siteModeOf({ siteOffline: true, siteSignedInOnly: true })).toBe("offline");
    expect(siteModeOf({ siteOffline: false, siteSignedInOnly: true })).toBe("signed_in_only");
    expect(siteModeOf({ siteOffline: false, siteSignedInOnly: false })).toBe("public");
  });
});
