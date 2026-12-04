import { describe, expect, it } from "vitest";

import { bodyOverCap, PUBLIC_FORM_MAX_BYTES, publicFormBodyCap } from "../../src/lib/public-api.js";

// The cap on a public form's body (lib/public-api.ts): which routes it covers,
// and what counts as over it.

describe("publicFormBodyCap", () => {
  it("covers the public forms and the sign-in doors", () => {
    for (const path of ["/api/contact", "/api/membership/join", "/api/events/abc/book", "/api/auth/login", "/api/subscribe", "/api/donate"]) {
      expect(publicFormBodyCap("POST", path), path).toBe(PUBLIC_FORM_MAX_BYTES);
    }
  });

  it("leaves the call for proposals, the webhooks and the OIDC token call to their own limits", () => {
    for (const path of ["/api/events/abc/proposals", "/api/stripe/webhook", "/api/email/events", "/api/zoom/events", "/api/ext/mailchimp/webhook", "/api/oidc/token"]) {
      expect(publicFormBodyCap("POST", path), path).toBeNull();
    }
  });

  it("leaves a GET, and a route off the public list, alone", () => {
    expect(publicFormBodyCap("GET", "/api/events/abc/calendar.ics")).toBeNull();
    expect(publicFormBodyCap("POST", "/api/members")).toBeNull();
  });
});

describe("bodyOverCap", () => {
  const h = (init: Record<string, string>) => new Headers(init);
  it("is over when the declared length is", () => {
    expect(bodyOverCap(h({ "content-length": "1001" }), 1000)).toBe(true);
    expect(bodyOverCap(h({ "content-length": "1000" }), 1000)).toBe(false);
    expect(bodyOverCap(h({ "content-length": "lots" }), 1000)).toBe(true);
  });

  it("is over when a body states no length, and not when there is no body", () => {
    expect(bodyOverCap(h({ "transfer-encoding": "chunked" }), 1000)).toBe(true);
    expect(bodyOverCap(h({}), 1000)).toBe(false);
  });
});
