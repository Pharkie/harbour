import { describe, expect, it } from "vitest";

import { LINK_LIFETIME_SENTENCE, TOKEN_TTL_BY_PURPOSE, linkLifetime, type TokenPurpose } from "../../src/lib/reset-links";

// 🛑 THE WORDS AND THE MILLISECONDS MUST AGREE. `/reset-password/<token>` serves
// both the one-hour reset link and the seven-day guest set-password link, so the
// sentence is derived from the TTL rather than typed. This file stops the
// derivation itself going quietly wrong, and fails if somebody changes a TTL to
// a value the speller has no word for.
describe("linkLifetime derives the words from the TTL", () => {
  it("says what the numbers actually are", () => {
    expect(linkLifetime("reset")).toBe("one hour");
    expect(linkLifetime("set-password")).toBe("seven days");
    expect(linkLifetime("welcome")).toBe("ninety days");
  });

  // The arithmetic, independently of the words: a wrong word and a wrong number
  // would otherwise agree with each other.
  it.each([
    ["reset", 60 * 60 * 1000],
    ["set-password", 7 * 24 * 60 * 60 * 1000],
    ["welcome", 90 * 24 * 60 * 60 * 1000],
  ] as [TokenPurpose, number][])("%s is %d ms", (purpose, ms) => {
    expect(TOKEN_TTL_BY_PURPOSE[purpose]).toBe(ms);
  });

  it("never falls through to a bare number for a purpose we ship", () => {
    // A TTL changed to, say, 45 days would render "45 days" — legible, but not
    // the register the rest of this prose is written in. Fail here instead, so
    // whoever changes it adds the word.
    for (const purpose of Object.keys(TOKEN_TTL_BY_PURPOSE) as TokenPurpose[]) {
      expect(linkLifetime(purpose)).toMatch(/^[a-z-]+ (hour|day|minute)s?$/);
    }
  });
});

describe("every purpose has a sentence, and it contains its own duration", () => {
  it.each(Object.keys(TOKEN_TTL_BY_PURPOSE) as TokenPurpose[])("%s", (purpose) => {
    expect(LINK_LIFETIME_SENTENCE[purpose]).toContain(linkLifetime(purpose));
  });
});
