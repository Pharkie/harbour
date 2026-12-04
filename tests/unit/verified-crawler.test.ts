import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { VERIFIED_BOT_HEADER, isVerifiedCrawler } from "../../src/services/directory-rate.js";

// A Cloudflare edge address (162.158.0.0/15) and an ordinary visitor's.
const EDGE = "162.158.1.1";
const VISITOR = "203.0.113.9";
const TOKEN = "unit-test-bot-token";

const req = (peer: string, header?: string) =>
  new Request("https://harbour.example/find-a-therapist/x", {
    headers: { "x-forwarded-for": `198.51.100.7, ${peer}`, ...(header === undefined ? {} : { [VERIFIED_BOT_HEADER]: header }) },
  });

const saved = process.env.VERIFIED_BOT_TOKEN;
beforeEach(() => {
  process.env.VERIFIED_BOT_TOKEN = TOKEN;
});
afterEach(() => {
  if (saved === undefined) delete process.env.VERIFIED_BOT_TOKEN;
  else process.env.VERIFIED_BOT_TOKEN = saved;
});

describe("isVerifiedCrawler", () => {
  it("accepts the secret from a Cloudflare address", () => {
    expect(isVerifiedCrawler(req(EDGE, TOKEN))).toBe(true);
  });

  it("refuses the same header sent straight to the box, from an address that is not Cloudflare's", () => {
    expect(isVerifiedCrawler(req(VISITOR, TOKEN))).toBe(false);
  });

  it("refuses a wrong or missing secret through Cloudflare, so a visitor's own zone cannot forge it", () => {
    expect(isVerifiedCrawler(req(EDGE, "guess"))).toBe(false);
    expect(isVerifiedCrawler(req(EDGE, `${TOKEN}x`))).toBe(false);
    expect(isVerifiedCrawler(req(EDGE))).toBe(false);
  });

  it("exempts nobody while no secret is set", () => {
    delete process.env.VERIFIED_BOT_TOKEN;
    expect(isVerifiedCrawler(req(EDGE, ""))).toBe(false);
    expect(isVerifiedCrawler(req(EDGE, "undefined"))).toBe(false);
  });
});
