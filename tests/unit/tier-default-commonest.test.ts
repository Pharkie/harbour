import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { commonestJoinableTier, type MembershipTierOption } from "../../src/lib/membership-tiers.js";

// The rule "Add a person" opens on, and the assertion that the form actually
// applies it. The integration file beside this one proves the counts come from
// the register; this one pins the edge cases, which are cheaper without a
// database, and closes the gap that no React test tooling in this repo leaves.

const tier = (over: Partial<MembershipTierOption> & Pick<MembershipTierOption, "slug">): MembershipTierOption => ({
  name: over.slug,
  pricePennies: 5000,
  sort: 0,
  joinable: true,
  liveMembers: 0,
  ...over,
});

describe("the commonest joinable tier", () => {
  it("is the joinable tier with the most current members", () => {
    const tiers = [
      tier({ slug: "student", sort: 0, liveMembers: 35 }),
      tier({ slug: "uk-member", sort: 1, liveMembers: 12 }),
      tier({ slug: "intl-member", sort: 2, liveMembers: 4 }),
    ];
    expect(commonestJoinableTier(tiers)?.slug).toBe("student");
  });

  it("follows the counts rather than the order, the price or the name", () => {
    // 🛑 THE ONE THAT WOULD CATCH A HARD-CODED ANSWER COMING BACK. Same three
    // tiers, same canonical order, same prices — only the counts moved.
    const tiers = [
      tier({ slug: "student", sort: 0, liveMembers: 4 }),
      tier({ slug: "uk-member", sort: 1, liveMembers: 12 }),
      tier({ slug: "intl-member", sort: 2, liveMembers: 35 }),
    ];
    expect(commonestJoinableTier(tiers)?.slug).toBe("intl-member");
  });

  it("ignores a tier nobody can join, whatever its count", () => {
    // Life is granted and never expires, so it must never be a default: the
    // office would be handing out free permanent membership by pressing Save.
    const tiers = [
      tier({ slug: "life", sort: 0, pricePennies: 0, joinable: false, liveMembers: 400 }),
      tier({ slug: "uk-member", sort: 1, liveMembers: 12 }),
    ];
    expect(commonestJoinableTier(tiers)?.slug).toBe("uk-member");
  });

  it("has no answer when no joinable tier has a member", () => {
    expect(commonestJoinableTier([])).toBeNull();
    expect(commonestJoinableTier([tier({ slug: "uk-member", liveMembers: 0 })])).toBeNull();
    expect(commonestJoinableTier([tier({ slug: "life", joinable: false, liveMembers: 400 })])).toBeNull();
  });

  it("breaks a tie on the canonical order, so the answer is stable", () => {
    const tiers = [tier({ slug: "student", sort: 0, liveMembers: 12 }), tier({ slug: "uk-member", sort: 1, liveMembers: 12 })];
    expect(commonestJoinableTier(tiers)?.slug).toBe("student");
  });
});

// 🛑 THE FORM HAS TO ACTUALLY ASK. This repo has no React test-renderer, so the
// effect in NewPerson cannot be exercised — and a correct rule that the form
// ignores is exactly the failure the membership-predicate chokepoint test
// catches: an import left in place while the call is replaced. Same technique
// here, and the same reason: without it, a hard-coded `tierSlug: "uk-member"`
// could come back and every assertion above would stay green.
describe("Add a person applies the rule rather than naming a tier", () => {
  const src = readFileSync(fileURLToPath(new URL("../../src/admin/NewPerson.tsx", import.meta.url)), "utf8");
  // Comments stripped: this file documents the slug it removed, by name, and
  // that sentence must not read as the literal coming back.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("calls commonestJoinableTier", () => {
    expect(code, "NewPerson must import commonestJoinableTier").toContain("commonestJoinableTier");
    expect(/\bcommonestJoinableTier\s*\(/.test(code), "…and call it — an unused import is not a default").toBe(true);
  });

  it("names no membership tier slug at all", () => {
    for (const slug of ["uk-member", "intl-member", "student", "life"]) {
      expect(code, `NewPerson must not name the "${slug}" tier — the default is counted, not typed`).not.toContain(`"${slug}"`);
    }
  });
});
