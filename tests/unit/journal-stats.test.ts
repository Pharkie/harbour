import { describe, expect, it } from "vitest";

import { isBotUserAgent, parseStatsRange, shouldCountUsage } from "../../src/services/journal-stats.js";

// The counting rules (docs/journal-stats.md): bots and staff never count;
// ordinary members and signed-out browsers do.
describe("journal-stats counting rules", () => {
  const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  const SAFARI_IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

  it("passes real browsers", () => {
    expect(isBotUserAgent(CHROME)).toBe(false);
    expect(isBotUserAgent(SAFARI_IOS)).toBe(false);
  });

  it("catches the major crawlers, HTTP libraries and headless browsers", () => {
    for (const ua of [
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
      "Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)",
      "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
      "curl/8.4.0",
      "python-requests/2.31.0",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/126.0.0.0 Safari/537.36",
      "Wget/1.21",
      "axios/1.6.8",
    ]) {
      expect(isBotUserAgent(ua), ua).toBe(true);
    }
  });

  it("treats a missing/blank UA as a bot (real browsers always send one)", () => {
    expect(isBotUserAgent(null)).toBe(true);
    expect(isBotUserAgent(undefined)).toBe(true);
    expect(isBotUserAgent("  ")).toBe(true);
  });

  it("does not flag the Cubot phone brand", () => {
    expect(isBotUserAgent("Mozilla/5.0 (Linux; Android 13; Cubot X70) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36")).toBe(false);
  });

  it("excludes staff but counts members and signed-out visitors", () => {
    expect(shouldCountUsage(null, CHROME)).toBe(true);
    expect(shouldCountUsage({ id: "m1", role: "member" }, CHROME)).toBe(true);
    expect(shouldCountUsage({ id: "s1", role: "superadmin" }, CHROME)).toBe(false);
    expect(shouldCountUsage({ id: "j1", role: "journal_admin" }, CHROME)).toBe(false);
  });

  it("never counts a bot, whoever is signed in", () => {
    expect(shouldCountUsage(null, "curl/8.4.0")).toBe(false);
    expect(shouldCountUsage({ id: "m1", role: "member" }, null)).toBe(false);
  });

  it("parses the range param defensively", () => {
    expect(parseStatsRange("12m")).toBe("12m");
    expect(parseStatsRange("all")).toBe("all");
    expect(parseStatsRange("30d")).toBe("30d");
    expect(parseStatsRange("nonsense")).toBe("30d");
    expect(parseStatsRange(null)).toBe("30d");
  });
});

describe("usage tokens", () => {
  it("verify for their own target and time only", async () => {
    const { usageToken, verifyUsageToken, parseUsageBeacon, USAGE_TOKEN_TTL_MS } = await import("../../src/services/journal-stats.js");
    const id = "00000000-0000-0000-0000-000000000001";
    const t = usageToken("article", id, { fullText: true }, 1_000_000);
    expect(verifyUsageToken(t, "article", id, 1_000_000)).toMatchObject({ fullText: true });
    expect(verifyUsageToken(t, "issue", id, 1_000_000)).toBeNull();
    expect(verifyUsageToken(t, "article", "00000000-0000-0000-0000-000000000002", 1_000_000)).toBeNull();
    expect(verifyUsageToken(t, "article", id, 1_000_000 + USAGE_TOKEN_TTL_MS + 1)).toBeNull();
    expect(verifyUsageToken(t.replace(".1.", ".0."), "article", id, 1_000_000)).toBeNull();
    expect(verifyUsageToken("view", "article", id)).toBeNull();
    expect(parseUsageBeacon(`view ${t}`)).toEqual({ event: "view", token: t });
    expect(parseUsageBeacon(`read ${t}`)).toBeNull();
    expect(parseUsageBeacon("")).toBeNull();
  });
});
