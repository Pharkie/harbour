import type { IncomingMessage } from "node:http";

import { describe, expect, it } from "vitest";

import { createRequest } from "astro/app/node";

import { clientIp } from "../../src/services/rate-limit.js";

// The real Node-adapter path: Astro's createRequest builds the Request and sets
// clientAddress from the FIRST X-Forwarded-For entry when the Host validates (a
// value the visitor chose). clientIp() must never let that value, or a forged
// header, pick the rate-limit bucket. The chain on the box: visitor ->
// Cloudflare -> Caddy -> app. Caddy appends its TCP peer to X-Forwarded-For
// (and from a non-Cloudflare peer replaces what the client sent), so the LAST
// entry is the one hop the client cannot write; Cf-Connecting-Ip counts only
// when that peer is a Cloudflare edge.
const ALLOWED = [{ hostname: "harbour.example", protocol: "https" }];
const CADDY = "fd00::4"; // the socket peer the app sees: Caddy, on the docker network

function viaAstro(headers: Record<string, string>, socketAddress = CADDY) {
  const req = {
    method: "GET",
    url: "/api/auth/login",
    // What Caddy sends: TLS ended at the proxy, so Astro needs the forwarded proto/host to validate the Host.
    headers: { host: "harbour.example", "x-forwarded-proto": "https", "x-forwarded-host": "harbour.example", ...headers },
    socket: { remoteAddress: socketAddress, on() {}, off() {} },
  } as unknown as IncomingMessage;
  const request = createRequest(req, { allowedDomains: ALLOWED });
  const clientAddress = Reflect.get(request, Symbol.for("astro.clientAddress")) as string | undefined;
  return { request, clientAddress, ip: clientIp(request, clientAddress) };
}

describe("clientIp through Astro's real createRequest", () => {
  it("shows the hazard: Astro hands the visitor's first X-Forwarded-For entry over as clientAddress", () => {
    expect(viaAstro({ "x-forwarded-for": "192.0.2.66, 203.0.113.9" }).clientAddress).toBe("192.0.2.66");
  });

  it("a forged X-Forwarded-For does not choose the bucket (non-Cloudflare visitor, Caddy replaced it)", () => {
    expect(viaAstro({ "x-forwarded-for": "198.51.100.7" }).ip).toBe("198.51.100.7");
    // Caddy appended the real peer after what the visitor sent.
    expect(viaAstro({ "x-forwarded-for": "192.0.2.66, 192.0.2.77, 198.51.100.7" }).ip).toBe("198.51.100.7");
  });

  it("a forged Cf-Connecting-Ip from a non-Cloudflare peer is ignored", () => {
    expect(viaAstro({ "x-forwarded-for": "198.51.100.7", "cf-connecting-ip": "192.0.2.66" }).ip).toBe("198.51.100.7");
  });

  it("via Cloudflare: the visitor is Cf-Connecting-Ip, whatever X-Forwarded-For the visitor wrote", () => {
    const real = viaAstro({ "x-forwarded-for": "192.0.2.66, 203.0.113.9, 2a06:98c7:1::5", "cf-connecting-ip": "203.0.113.9" });
    expect(real.ip).toBe("203.0.113.9");
    const other = viaAstro({ "x-forwarded-for": "192.0.2.99, 203.0.113.9, 2a06:98c7:1::5", "cf-connecting-ip": "203.0.113.9" });
    expect(other.ip).toBe(real.ip);
  });

  it("a visitor claiming a Cloudflare hop of their own still gets their own address", () => {
    expect(viaAstro({ "x-forwarded-for": "2a06:98c7:1::5, 198.51.100.7", "cf-connecting-ip": "192.0.2.66" }).ip).toBe("198.51.100.7");
  });

  it("no usable hop: the fallback is the real socket, never a visitor-written value", () => {
    for (const xff of ["", " , ,", ","]) {
      const r = viaAstro(xff === "" ? {} : { "x-forwarded-for": xff });
      expect(r.clientAddress).toBe(CADDY);
      expect(r.ip).toBe(CADDY);
    }
  });

  it("an unvalidated Host gets the socket as clientAddress, not the header", () => {
    const { clientAddress } = viaAstro({ host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-for": "192.0.2.66, 203.0.113.9" });
    expect(clientAddress).toBe(CADDY);
  });
});
