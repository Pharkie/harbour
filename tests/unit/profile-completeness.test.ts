import { describe, expect, it } from "vitest";

import { profileCompleteness, type CompletenessInput } from "../../src/lib/profile-completeness";

const empty: CompletenessInput = {
  hasPhoto: false,
  bio: "",
  accreditation: "",
  town: "",
  tradingName: "",
  website: "",
  languages: "",
  clientTypes: [],
};

const full: CompletenessInput = {
  hasPhoto: true,
  bio: "I work existentially with individuals.",
  accreditation: "UKCP",
  town: "London, UK",
  tradingName: "Riverside Therapy",
  website: "https://example.com",
  languages: "English, French",
  clientTypes: ["Individuals", "Online"],
};

describe("profileCompleteness", () => {
  it("scores an empty profile at 0 with everything missing", () => {
    const c = profileCompleteness(empty);
    expect(c.score).toBe(0);
    expect(c.done).toBe(0);
    // Six: Town and Practice name are not scored. The first is edited on a
    // different page from the one the nudge opens (and is moot, since you cannot
    // be listed without a placeable address); the second is optional, and scoring
    // an optional field as a shortfall tells somebody they are incomplete for a
    // choice they made.
    expect(c.total).toBe(6);
    expect(c.missing).toHaveLength(6);
  });

  it("scores a full profile at 100 with nothing missing", () => {
    const c = profileCompleteness(full);
    expect(c.score).toBe(100);
    expect(c.done).toBe(6);
    expect(c.missing).toHaveLength(0);
  });

  it("rounds the percentage and lists the right missing items", () => {
    const c = profileCompleteness({ ...full, hasPhoto: false, website: "   " });
    expect(c.done).toBe(4); // 4 of 6
    expect(c.score).toBe(67);
    expect(c.missing.map((m) => m.key).sort()).toEqual(["photo", "website"]);
  });

  it("treats whitespace-only text as not filled", () => {
    const c = profileCompleteness({ ...empty, bio: "   \n  " });
    expect(c.done).toBe(0);
  });

  it("counts 'who you work with' done only with at least one option", () => {
    expect(profileCompleteness({ ...empty, clientTypes: [] }).items.find((i) => i.key === "clientTypes")?.done).toBe(false);
    expect(profileCompleteness({ ...empty, clientTypes: ["Groups"] }).items.find((i) => i.key === "clientTypes")?.done).toBe(true);
  });
});

// Each item has a label for the list and a phrase for the one-item heading
// ("Your listing is missing <phrase>"); neither may be blank.
describe("the missing-detail phrases", () => {
  const NONE = { hasPhoto: false, bio: "", accreditation: "", town: "", tradingName: "", website: "", languages: "", clientTypes: [] };

  it("gives every item both forms, and never an empty one", () => {
    for (const item of profileCompleteness(NONE).items) {
      expect(item.label.trim(), `${item.key} has no label`).not.toBe("");
      expect(item.phrase.trim(), `${item.key} has no phrase`).not.toBe("");
    }
  });
});
