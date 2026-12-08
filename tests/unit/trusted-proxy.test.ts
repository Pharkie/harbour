import { afterEach, describe, expect, it } from "vitest";

import { clientIp } from "../../src/services/rate-limit.js";
import { refreshTrustedProxies, setTrustedProxyAddresses } from "../../src/services/trusted-proxy.js";

// The visitor is the last X-Forwarded-For entry only when the connection came
// from the proxy. A caller that reaches the app directly writes the header
// itself, so its own connection address is the answer.

afterEach(() => setTrustedProxyAddresses(null));

const withXff = (xff: string) => new Request("https://harbour.example/x", { headers: { "x-forwarded-for": xff } });

describe("the rate limiter's client address", () => {
  it("believes X-Forwarded-For from the proxy's address", () => {
    setTrustedProxyAddresses(["198.51.100.5"]);
    expect(clientIp(withXff("192.0.2.1, 203.0.113.9"), "198.51.100.5")).toBe("203.0.113.9");
    expect(clientIp(withXff("203.0.113.9"), "::ffff:198.51.100.5")).toBe("203.0.113.9");
  });

  it("ignores the header from any other connection: a caller cannot steer its own key", () => {
    setTrustedProxyAddresses(["198.51.100.5"]);
    const a = clientIp(withXff("198.51.100.1"), "198.51.100.9");
    const b = clientIp(withXff("198.51.100.2"), "198.51.100.9");
    expect(a).toBe("198.51.100.9");
    expect(b).toBe("198.51.100.9");
  });

  it("reads the header as before while the proxy's address is not known", () => {
    expect(clientIp(withXff("192.0.2.1, 203.0.113.9"), "198.51.100.9")).toBe("203.0.113.9");
  });
});

describe("finding the proxy", () => {
  it("takes every address its name resolves to", async () => {
    await refreshTrustedProxies(async () => [{ address: "198.51.100.5" }, { address: "fd00::5" }]);
    expect(clientIp(withXff("203.0.113.9"), "fd00::5")).toBe("203.0.113.9");
    expect(clientIp(withXff("203.0.113.9"), "198.51.100.6")).toBe("198.51.100.6");
  });

  it("leaves things as they were when the name does not resolve", async () => {
    await refreshTrustedProxies(async () => {
      throw new Error("ENOTFOUND");
    });
    expect(clientIp(withXff("203.0.113.9"), "198.51.100.6")).toBe("203.0.113.9");
  });
});
