import { describe, expect, it } from "vitest";

import { FIELD_PAGES, fieldText, fieldsOf, isFieldPage } from "../../src/lib/site-fields.js";
import { parseFields } from "../../src/lib/site-blocks.js";

// The homepage and /about keep their code layouts and edit NAMED TEXTS. What
// makes that safe is the fallback: an unset or cleared field shows the copy
// written in code, so the Society can never leave a hole in the front page.

describe("field pages", () => {
  it("knows which pages edit fields rather than blocks", () => {
    expect(isFieldPage("")).toBe(true);
    expect(isFieldPage("about")).toBe(false);
    expect(isFieldPage("/about")).toBe(false);
    expect(isFieldPage("constitution")).toBe(false);
    expect(isFieldPage("constructor")).toBe(false);
    expect(fieldsOf("constructor")).toEqual([]);
  });

  it("gives every field a fallback, because a blank one must not blank the page", () => {
    for (const [slug, groups] of Object.entries(FIELD_PAGES)) {
      for (const field of groups.flatMap((g) => g.fields)) {
        expect(field.fallback.trim(), `${slug || "(homepage)"} · ${field.key} has no fallback`).not.toBe("");
        expect(field.label.trim(), `${slug || "(homepage)"} · ${field.key} has no label`).not.toBe("");
      }
    }
  });

  it("has no duplicate keys within a page", () => {
    for (const slug of Object.keys(FIELD_PAGES)) {
      const keys = fieldsOf(slug).map((f) => f.key);
      expect(new Set(keys).size, `${slug || "(homepage)"} repeats a field key`).toBe(keys.length);
    }
  });
});

describe("fieldText", () => {
  const key = "heroHeading";
  const fallback = fieldsOf("").find((f) => f.key === key)!.fallback;

  it("shows what the Society wrote", () => {
    expect(fieldText("", { [key]: "Something else entirely" }, key)).toBe("Something else entirely");
  });

  it("falls back when the field was never set", () => {
    expect(fieldText("", {}, key)).toBe(fallback);
    expect(fieldText("", undefined, key)).toBe(fallback);
  });

  it("falls back when somebody CLEARS the box", () => {
    // The failure this prevents: an empty hero on the front page of the site.
    expect(fieldText("", { [key]: "" }, key)).toBe(fallback);
    expect(fieldText("", { [key]: "   " }, key)).toBe(fallback);
  });

  it("returns nothing for a key no page declares, rather than guessing", () => {
    expect(fieldText("", {}, "notAField")).toBe("");
  });
});

describe("parseFields", () => {
  it("keeps strings and drops everything else", () => {
    expect(parseFields({ a: "one", b: 2, c: null, d: { e: "f" }, g: "  " })).toEqual({ a: "one" });
  });

  it("survives junk", () => {
    expect(parseFields(null)).toEqual({});
    expect(parseFields("fields")).toEqual({});
    expect(parseFields(["a"])).toEqual({});
  });
});
