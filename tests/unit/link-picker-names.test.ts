import { describe, expect, it } from "vitest";

import { DEVELOPER_PAGES, LINKABLE_CODE_PAGES, nameFromSlug, ONE_TIME_PAGES, siteOpenHref } from "../../src/lib/site-routes";
import { APP_SECTIONS_INFO } from "../../src/lib/site-sections";

/**
 * The internal-link picker searches an item's label and its address. Typing
 * "find" has to offer Find a therapist, so each section carries the name the
 * public site gives it, not a developer's ("Directory" appears nowhere on the
 * public site).
 */
describe("what the link picker calls a coded page", () => {
  it("🛑 offers Find a therapist to somebody who types 'find'", () => {
    // The picker's own matcher: label + address, lowercased, substring.
    const matches = (slug: string, typed: string) => `${nameFromSlug(slug)} /${slug}`.toLowerCase().includes(typed);
    expect(matches("find-a-therapist", "find")).toBe(true);
    expect(matches("find-a-therapist", "therapist")).toBe(true);
    // The address still works, for whoever thinks in URLs.
    expect(matches("find-a-therapist", "/find-a-therapist")).toBe(true);
  });

  it("takes the section names from ONE place, so they cannot drift", () => {
    // If the nav is renamed, the picker follows. The alternative — repeating
    // "Find a therapist" here — is how copies drift (see the shared-vocabulary
    // rule in CLAUDE.md).
    for (const section of APP_SECTIONS_INFO) {
      expect(nameFromSlug(section.path.replace(/^\//, ""))).toBe(section.label);
    }
  });

  it("still names a page nobody has given a public name", () => {
    expect(nameFromSlug("some-new-route")).toBe("Some new route");
    expect(nameFromSlug("/for-contributors")).toBe("For contributors");
  });

  it("🛑 names a wizard or token page for what the visitor is doing there, not by its last word", () => {
    // Built in code listed these as "Step" and "Claim".
    expect(nameFromSlug("renew/step")).toBe("Renewing your membership");
    expect(nameFromSlug("proposals/claim")).toBe("Add your proposal to your membership");
    const lastWord = DEVELOPER_PAGES.filter((slug) => slug.includes("/") && nameFromSlug(slug) === nameFromSlug(slug.split("/").pop()!));
    expect(lastWord, `${lastWord.join(", ")} are named by their last word`).toEqual([]);
  });

  it("🛑 keeps pages only a one-time link reaches out of the Internal link picker", () => {
    // Still pages of the site, so Built in code lists them.
    for (const slug of ONE_TIME_PAGES) {
      expect(DEVELOPER_PAGES).toContain(slug);
      expect(LINKABLE_CODE_PAGES).not.toContain(slug);
    }
    // A link from a page to the place a reader starts is still offered.
    expect(LINKABLE_CODE_PAGES).toEqual(expect.arrayContaining(["renew", "welcome", "membership", "find-a-therapist"]));
  });

  it("🛑 leaves no coded page reading as a slug in the picker", () => {
    // A page offered as "Events/past" or "Journal/issues" is one the reader has
    // to translate. Every developer page either has a public name or is a
    // single word that reads as one.
    const awkward = DEVELOPER_PAGES.filter((slug) => {
      const name = nameFromSlug(slug);
      return name.includes("/") || name !== name.trim() || name.length < 2;
    });
    expect(awkward, `${awkward.join(", ")} read as slugs`).toEqual([]);
  });
});

describe("siteOpenHref: where the Pages screen's Open goes", () => {
  it("opens a page on the site at its address and one off it as its preview", () => {
    expect(siteOpenHref("about")).toBe("/about");
    expect(siteOpenHref("about/history", false)).toBe("/about/history?preview=1");
  });

  it("draws no link for a one-time page", () => {
    for (const slug of ONE_TIME_PAGES) expect(siteOpenHref(slug), slug).toBeNull();
  });
});
