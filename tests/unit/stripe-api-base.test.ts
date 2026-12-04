import { describe, expect, it } from "vitest";

import { parseStripeApiBase } from "../../src/lib/stripe-keys.js";
import { stripeStubUrl } from "../e2e/_stripe-stub-url.js";

/**
 * WHERE `STRIPE_API_BASE` IS ALLOWED TO POINT.
 *
 * 🛑 IT REDIRECTS EVERY STRIPE CALL, SECRET KEY INCLUDED. `getStripe()` passes
 * the parsed host, port and protocol straight into the stripe-node client, so
 * whatever this names receives the `Authorization: Bearer sk_…` header, the
 * customer emails, the card metadata and the refunds. Accepted in any
 * `HARBOUR_ENV` and over plain http, one line reading
 * `STRIPE_API_BASE=http://collector.example/` in `deploy/.env` would send the
 * Society's live secret key off the box on the first request, silently.
 * `deploy/docker-compose.yml` does not pass the variable through, but "a file
 * we have not edited yet" is not a control.
 *
 * The one thing it exists for is a stub the test run starts itself, on
 * loopback. So loopback is not a restriction on the use case; it is the use
 * case, and everything else throws.
 */

describe("parseStripeApiBase", () => {
  it("unset is the only way to ask for api.stripe.com", () => {
    expect(parseStripeApiBase(undefined)).toBeNull();
    expect(parseStripeApiBase(null)).toBeNull();
    expect(parseStripeApiBase("")).toBeNull();
  });

  it("🛑 accepts the loopback stub the e2e suite actually starts", () => {
    // One side of the assertion derives from the real artefact: this is the
    // value playwright.config.ts sets on the payments server, computed by the
    // same function it calls.
    const stub = stripeStubUrl();
    expect(stub).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(parseStripeApiBase(stub)).toEqual({ host: "127.0.0.1", port: new URL(stub).port, protocol: "http" });
  });

  it("accepts the other spellings of this machine", () => {
    expect(parseStripeApiBase("http://localhost:4321")).toEqual({ host: "localhost", port: "4321", protocol: "http" });
    expect(parseStripeApiBase("http://127.0.0.2:9/")).toEqual({ host: "127.0.0.2", port: "9", protocol: "http" });
    expect(parseStripeApiBase("https://[::1]:8443/")).toEqual({ host: "[::1]", port: "8443", protocol: "https" });
    // No port named — the scheme's default, as the client would use.
    expect(parseStripeApiBase("http://127.0.0.1")).toEqual({ host: "127.0.0.1", port: "80", protocol: "http" });
    expect(parseStripeApiBase("https://127.0.0.1")).toEqual({ host: "127.0.0.1", port: "443", protocol: "https" });
  });

  it("🛑 throws on anywhere else, rather than quietly sending the key there", () => {
    for (const value of ["http://collector.example/", "https://api.stripe.com.evil.example/", "https://192.168.1.10:8443/", "http://10.0.0.5/", "https://stripe-mock.internal/"]) {
      expect(() => parseStripeApiBase(value), value).toThrow(/loopback/);
    }
  });

  it("a name that merely resolves to loopback is not this machine", () => {
    // `localhost.localdomain`, a hosts-file alias, an attacker's A record for
    // 127.0.0.1 — all resolve locally and none of them are checkable here.
    // Refusing them costs nothing: the stub is addressed by literal.
    expect(() => parseStripeApiBase("http://localhost.localdomain:9/")).toThrow(/loopback/);
    expect(() => parseStripeApiBase("http://lvh.me:9/")).toThrow(/loopback/);
  });

  it("still throws on a malformed value and on a non-web scheme", () => {
    // Falling back to null on a typo would put the client back on
    // api.stripe.com, the exact outcome the variable exists to prevent.
    expect(() => parseStripeApiBase("not a url")).toThrow(/not a URL/);
    expect(() => parseStripeApiBase("ftp://127.0.0.1/")).toThrow(/http:\/\/ or https:\/\//);
  });
});
