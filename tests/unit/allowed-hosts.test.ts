import { afterEach, describe, expect, it, vi } from "vitest";

import { hostAllowed, trustedOrigin } from "../../src/lib/allowed-hosts.js";
import { blocksOnOrigin } from "../../src/lib/origin-check.js";
import { ORG_ADMIN_HOST, ORG_PUBLIC_HOSTS } from "../../src/lib/org.js";

// A request's Host is whatever its sender wrote. Harbour answers only to the
// hosts its configuration names, and a link that leaves the site takes its
// origin from that list, never from the request.

afterEach(() => vi.unstubAllEnvs());

/** A production-like installation: the base URL is a real host, not a local address. */
const inProduction = () => vi.stubEnv("PUBLIC_BASE_URL", `https://${ORG_PUBLIC_HOSTS[0]}`);

describe("which hosts Harbour answers to", () => {
  it("answers to the admin host and every public host, and no other name", () => {
    inProduction();
    for (const host of [ORG_ADMIN_HOST, ...ORG_PUBLIC_HOSTS]) expect(hostAllowed(host), host).toBe(true);
    expect(hostAllowed(ORG_ADMIN_HOST.toUpperCase())).toBe(true);
    for (const host of ["evil.example", `${ORG_ADMIN_HOST}.evil.example`, `evil.${ORG_ADMIN_HOST}`, `${ORG_ADMIN_HOST}:8080`, `${ORG_ADMIN_HOST}@evil.example`, "harbour-app:4321", "127.0.0.1:4321", "localhost", "", "a b"]) {
      expect(hostAllowed(host), host).toBe(false);
    }
    expect(hostAllowed(null)).toBe(false);
  });

  it("lets a local address through only where the installation is itself local", () => {
    vi.stubEnv("PUBLIC_BASE_URL", "http://localhost:4321");
    for (const host of ["localhost:4321", "127.0.0.1:4512", "[::1]:4321", "harbour.localhost:4321"]) expect(hostAllowed(host), host).toBe(true);
    expect(hostAllowed("harbour-app:4321")).toBe(false);
    inProduction();
    expect(hostAllowed("localhost:4321")).toBe(false);
  });
});

describe("the origin of a link that leaves the site", () => {
  it("is built from the configured host, so a forged Host cannot steer it", () => {
    inProduction();
    expect(trustedOrigin(new URL(`https://${ORG_ADMIN_HOST}/api/auth/forgot-password`))).toBe(`https://${ORG_ADMIN_HOST}`);
    expect(trustedOrigin(new URL("https://evil.example/api/auth/forgot-password"))).toBe(`https://${ORG_PUBLIC_HOSTS[0]}`);
    expect(trustedOrigin(new URL(`https://${ORG_ADMIN_HOST}:9999/x`))).toBe(`https://${ORG_PUBLIC_HOSTS[0]}`);
    expect(trustedOrigin(new URL("http://localhost:4321/x"))).toBe(`https://${ORG_PUBLIC_HOSTS[0]}`);
  });
});

describe("the CSRF origin check", () => {
  const post = (url: URL, origin: string) =>
    new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin }, body: "a=1" });

  it("compares with the configured origin, so a forged Host and a matching Origin still fail", () => {
    inProduction();
    const forged = new URL("https://evil.example/api/auth/login");
    expect(blocksOnOrigin(post(forged, "https://evil.example"), forged)).toBe(true);
    const real = new URL(`https://${ORG_ADMIN_HOST}/api/auth/login`);
    expect(blocksOnOrigin(post(real, `https://${ORG_ADMIN_HOST}`), real)).toBe(false);
    expect(blocksOnOrigin(post(real, "https://evil.example"), real)).toBe(true);
  });
});

describe("a configured base that is not local", () => {
  it("answers on its own port and scheme", async () => {
    vi.stubEnv("PUBLIC_BASE_URL", "http://staging.example.test:8080");
    expect(hostAllowed("staging.example.test:8080")).toBe(true);
    expect(hostAllowed("staging.example.test:9999")).toBe(false);
    expect(trustedOrigin(new URL("http://staging.example.test:8080/x"))).toBe("http://staging.example.test:8080");
  });
});
