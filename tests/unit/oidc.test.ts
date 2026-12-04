import { afterEach, describe, expect, it } from "vitest";

// Dormancy: with no OIDC_* env vars the provider must not exist — config null,
// discovery/JWKS absent, authorize a hard error (routes then 404). Mirrors the
// Stripe/SES dormant-until-keys pattern.
describe("oidc dormancy", () => {
  afterEach(async () => {
    const svc = await import("../../src/services/oidc.js");
    svc.resetOidcConfigForTests();
  });

  it("reports unconfigured and serves nothing without env", async () => {
    delete process.env.OIDC_CLIENT_ID;
    delete process.env.OIDC_CLIENT_SECRET;
    delete process.env.OIDC_REDIRECT_URI;
    delete process.env.OIDC_JWT_PRIVATE_KEY;
    const svc = await import("../../src/services/oidc.js");
    svc.resetOidcConfigForTests();
    expect(svc.isOidcConfigured()).toBe(false);
    expect(svc.discoveryDocument()).toBeNull();
    expect(svc.jwksDocument()).toBeNull();
    expect(
      svc.validateAuthorize({ clientId: "outline", redirectUri: "https://x/cb", responseType: "code", scope: "openid" }),
    ).toHaveProperty("hard");
  });
});
