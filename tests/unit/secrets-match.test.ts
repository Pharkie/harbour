import { describe, expect, it } from "vitest";

import { secretsMatch } from "../../src/services/secrets-match.js";

// The Mailchimp webhook key and the OIDC client secret are checked with this.
describe("secretsMatch", () => {
  it("accepts the same secret and refuses any other, whatever its length", () => {
    expect(secretsMatch("webhook-secret", "webhook-secret")).toBe(true);
    expect(secretsMatch("webhook-secreT", "webhook-secret")).toBe(false);
    expect(secretsMatch("webhook", "webhook-secret")).toBe(false);
    expect(secretsMatch("", "webhook-secret")).toBe(false);
  });
});
