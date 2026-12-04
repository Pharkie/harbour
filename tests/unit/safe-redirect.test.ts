import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { isSameSitePath, safeNextPath } from "../../src/lib/safe-redirect.js";

// The rule these tests defend: whatever a browser would do with the value as a
// Location header, safeNextPath must agree with. So the off-origin cases assert
// against the URL parser itself rather than against a hand-written expectation —
// otherwise both sides of the assertion come from the same assumption as the
// code, and the test only proves it is self-consistent.

const SITE = "https://harbour.example";

/** What a browser actually resolves this to, when handed it as a redirect. */
const browserWouldGo = (value: string): string => new URL(value, SITE).origin;

describe("safeNextPath", () => {
  describe("values that leave this origin", () => {
    // Each of these must be rejected. The reason they must be is asserted from
    // the parser, not asserted by me.
    const escapes = [
      "//evil.com",
      "/\\evil.com",
      "/\\/evil.com",
      "\\\\evil.com",
      "/\t/evil.com",
      "/\n/evil.com",
      "https://evil.com",
      "http://evil.com",
    ];

    it.each(escapes)("rejects %j", (value) => {
      expect(safeNextPath(value)).toBeNull();
    });

    it("and those really are off-origin — confirmed against the URL parser", () => {
      const offOrigin = escapes.filter((v) => {
        try {
          return browserWouldGo(v) !== SITE;
        } catch {
          return false; // unparseable is also fine to reject
        }
      });
      // If a future parser change made one of these harmless, this tells us
      // which, rather than silently over-testing.
      expect(offOrigin).toContain("/\\evil.com");
      expect(offOrigin).toContain("//evil.com");
    });
  });

  describe("values that stay here", () => {
    it.each([
      ["/account", "/account"],
      ["/account/details", "/account/details"],
      ["/find-a-therapist?page=2", "/find-a-therapist?page=2"],
      ["/journal/issues#current", "/journal/issues#current"],
    ])("keeps %j", (input, expected) => {
      expect(safeNextPath(input)).toBe(expected);
      // and the parser agrees it is same-origin
      expect(browserWouldGo(input)).toBe(SITE);
    });
  });

  describe("nothing to redirect to", () => {
    it.each([null, undefined, "", 42, {}, "account", "../admin"])("rejects %j", (value) => {
      expect(safeNextPath(value)).toBeNull();
    });
  });

  // 🛑 A BACKSLASH, RAW OR ENCODED, NEVER BELONGS IN A RETURN PATH.
  // The raw one the parser already catches. The encoded one is same-origin as it
  // stands, but it is one careless decode away from `/\evil.example`, and no
  // Harbour address has a backslash in it, so it is refused rather than trusted.
  describe("backslashes and schemes", () => {
    it.each([
      "/\\evil.example",
      "//evil.example",
      "/%5Cevil.example",
      "/%5cevil.example",
      "/journal/%5C%5Cevil.example",
      "/journal?next=\\evil.example",
      "https:evil.example",
      "https://evil.example",
    ])("rejects %j", (value) => {
      expect(safeNextPath(value)).toBeNull();
      expect(isSameSitePath(value)).toBe(false);
    });

    it("keeps an ordinary path, query and all", () => {
      expect(safeNextPath("/journal/being-and-time?purchase=soon")).toBe("/journal/being-and-time?purchase=soon");
      expect(isSameSitePath("/journal/being-and-time")).toBe(true);
    });
  });
});

// 🛑 ONE CHECK. A hand-written "starts with / and not //" lets `/\evil.example`
// through, so an article purchase's `back=` could bounce a paying reader to
// another host. This keeps the hand-written copy from coming back. A new
// caller wants `safeNextPath` (a redirect) or `isSameSitePath` (a yes/no).
describe("nothing in src/ hand-writes the same-site test", () => {
  const SRC = fileURLToPath(new URL("../../src", import.meta.url));
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx|astro)$/.test(name) ? [full] : [];
    });

  // A copy can take more than one shape. A regex such as `/^\/[a-z0-9/-]*$/i`
  // reads as "slug characters only" and passes `//134744072` (https://8.8.8.8/)
  // because its class admits a second slash.
  const COPIES: [string, RegExp][] = [
    ['startsWith("//")', /startsWith\(\s*["'`]\/\/["'`]\s*\)/],
    ["a leading-slash regex whose next class admits a slash", /\^\\\/\[[^\]]*\//],
    ["a leading-slash regex refusing a second by lookahead", /\^\\\/\(\?!/],
    ['a second character compared with "/"', /(?:\[1\]|charAt\(1\))\s*[!=]==?\s*["'`]\/["'`]/],
  ];

  it.each(COPIES)("finds no %s outside the helper", (_shape, pattern) => {
    const offenders = walk(SRC)
      .filter((file) => !file.endsWith(join("lib", "safe-redirect.ts")))
      .filter((file) => pattern.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });

  it("and each shape catches the copy it is named for", () => {
    const samples = ['p.startsWith("//")', "/^\\/[a-z0-9/-]*$/i.test(p)", "/^\\/(?!\\/)/.test(p)", 'p[1] !== "/"'];
    COPIES.forEach(([, pattern], i) => expect(pattern.test(samples[i]!)).toBe(true));
  });
});
