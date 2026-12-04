import { describe, expect, it } from "vitest";

import { clientIp } from "../../src/services/rate-limit.js";

// Caddy appends the real socket peer to X-Forwarded-For, so the trustworthy
// value is the LAST hop. A client can put anything before it; if we trusted the
// first hop a spoofed header would rotate the rate-limit key on every request
// and defeat the login / 2FA / reset / enquiry caps.
const req = (xff?: string) =>
  new Request("https://harbour.example/x", xff === undefined ? {} : { headers: { "x-forwarded-for": xff } });

describe("clientIp — trusts only the proxy-appended last hop", () => {
  it("returns the last (real) hop, not the client-supplied first one", () => {
    expect(clientIp(req("192.0.2.1, 203.0.113.9"))).toBe("203.0.113.9");
  });

  it("a spoofed leading value cannot change the key — the real IP stays stable", () => {
    const a = clientIp(req("192.0.2.2, 203.0.113.9"));
    const b = clientIp(req("192.0.2.3, 203.0.113.9"));
    const c = clientIp(req("evil, 203.0.113.9"));
    expect(new Set([a, b, c]).size).toBe(1);
    expect(a).toBe("203.0.113.9");
  });

  it("handles a single hop (direct-to-Caddy) and odd whitespace", () => {
    expect(clientIp(req("203.0.113.9"))).toBe("203.0.113.9");
    expect(clientIp(req("  192.0.2.1 ,  203.0.113.9 "))).toBe("203.0.113.9");
  });

  it("falls back to the socket address when there is no proxy header", () => {
    expect(clientIp(req(), "198.51.100.7")).toBe("198.51.100.7");
    expect(clientIp(req(""), "198.51.100.7")).toBe("198.51.100.7");
    expect(clientIp(req("  , ,"), "198.51.100.7")).toBe("198.51.100.7");
  });

  it("returns 'unknown' when neither header nor fallback is present", () => {
    expect(clientIp(req())).toBe("unknown");
  });
});

// Behind Cloudflare the peer Caddy sees is a Cloudflare edge; the visitor is in
// CF-Connecting-IP. That header counts ONLY when the peer is Cloudflare's.
describe("clientIp — behind Cloudflare", () => {
  const cf = (peer: string, connecting: string) =>
    new Request("https://harbour.example/x", { headers: { "x-forwarded-for": peer, "cf-connecting-ip": connecting } });

  it("reads CF-Connecting-IP when the peer is a Cloudflare edge, IPv4 or IPv6", () => {
    expect(clientIp(cf("162.158.1.20", "203.0.113.9"))).toBe("203.0.113.9");
    expect(clientIp(cf("2a06:98c7:1::5", "2001:db8::42"))).toBe("2001:db8::42");
    expect(clientIp(cf("::ffff:104.23.255.1", "203.0.113.9"))).toBe("203.0.113.9");
    // The socket address counts as the peer when there is no proxy hop.
    expect(clientIp(new Request("https://harbour.example/x", { headers: { "cf-connecting-ip": "203.0.113.9" } }), "172.71.0.1")).toBe("203.0.113.9");
  });

  it("🛑 ignores CF-Connecting-IP from any other peer: a spoof cannot rotate the key", () => {
    expect(clientIp(cf("198.51.100.7", "203.0.113.9"))).toBe("198.51.100.7");
    // A client claiming a Cloudflare hop of its own: Caddy's appended peer is last.
    expect(clientIp(cf("162.158.1.20, 198.51.100.7", "203.0.113.9"))).toBe("198.51.100.7");
    // Just outside a range.
    expect(clientIp(cf("104.32.0.1", "203.0.113.9"))).toBe("104.32.0.1");
    expect(clientIp(cf("2a06:98d0::1", "203.0.113.9"))).toBe("2a06:98d0::1");
  });

  it("behaves exactly as before when there is no CF-Connecting-IP", () => {
    expect(clientIp(req("162.158.1.20"))).toBe("162.158.1.20");
  });
});
