import { describe, expect, it } from "vitest";

import {
  NAV_CODED_ROUTES,
  codedRouteName,
  navLabel,
  navSectionOf,
  pageIdsUnderSection,
  pageMenuName,
  type NavSectionNode,
} from "../../src/lib/site-nav.js";
import { isReservedPath, nameFromSlug } from "../../src/lib/site-routes.js";

describe("the code routes the menu may point at", () => {
  it("🛑 is a SHORT hand-kept list, not every developer page", () => {
    // DEVELOPER_PAGES is the right answer for "can I edit this?" and the wrong
    // one here: it holds /welcome and /welcome/step, the onboarding wizard,
    // which is reached from an emailed link and would be nonsense in the
    // Society's main menu. Adding one here is meant to be a deliberate act.
    expect(NAV_CODED_ROUTES).not.toContain("welcome");
    expect(NAV_CODED_ROUTES).not.toContain("welcome/step");
    expect(NAV_CODED_ROUTES).not.toContain("account");
    expect(NAV_CODED_ROUTES).not.toContain("sign-in");
  });

  it("holds the three application sections, which are the ones the menu exists for", () => {
    expect(NAV_CODED_ROUTES).toContain("find-a-therapist");
    expect(NAV_CODED_ROUTES).toContain("events");
    expect(NAV_CODED_ROUTES).toContain("journal");
  });

  it("names every one of them the way the public site does", () => {
    // A picker you have to know the URL to search is a picker for developers.
    // PUBLIC_PAGE_NAMES is why typing "find" finds /directory, under its public
    // name, and not only a page called "Directory".
    for (const slug of NAV_CODED_ROUTES) {
      const name = nameFromSlug(slug);
      expect(name, `/${slug} has no readable name`).toBeTruthy();
      expect(name).not.toBe(slug);
    }
    expect(nameFromSlug("find-a-therapist")).toBe("Find a therapist");
  });

  it("is every one a real code route, so none can be a dead menu item", () => {
    // `isReservedPath` is derived from src/pages by tests/unit/site-routes.test.ts.
    // If one of these stops being a code route, it is either gone or has become
    // an editable page — and either way it does not belong on this list.
    for (const slug of NAV_CODED_ROUTES) expect(isReservedPath(slug), `/${slug} is not a code route`).toBe(true);
  });

  it("holds no duplicates and no leading slashes", () => {
    expect(new Set(NAV_CODED_ROUTES).size).toBe(NAV_CODED_ROUTES.length);
    for (const slug of NAV_CODED_ROUTES) expect(slug).not.toMatch(/^\/|\/$/);
  });
});

describe("what the menu calls an item", () => {
  it("🛑 calls a PAGE what the page is called, whatever its entry stored", () => {
    // The beta's "About the journal" is the page Existential Analysis Journal.
    // Its footer entry stores that heading as its label; the footer shows the page's title.
    expect(navLabel({ kind: "page", label: "Existential Analysis Journal", name: "About the journal" })).toBe("About the journal");
    expect(navLabel({ kind: "page", label: null, name: "Quarterly Circular" })).toBe("Quarterly Circular");
  });

  it("keeps a route's own words, which have no editor to be renamed in", () => {
    // `/contact`'s public name is "Contact the Society"; the label the office
    // types for the menu, "Contact", is what the menu shows.
    expect(navLabel({ kind: "route", label: "Contact", name: "Contact the Society" })).toBe("Contact");
    expect(navLabel({ kind: "route", label: null, name: "Contact the Society" })).toBe("Contact the Society");
    // Whitespace is not wording. A label of spaces would otherwise render an
    // item with nothing in it to click.
    expect(navLabel({ kind: "route", label: "   ", name: "Journal issues" })).toBe("Journal issues");
  });

  it("🛑 names a route with no words of its own by the top menu's word for it", () => {
    // What a route put back in a menu is called, now that nothing can retype it.
    expect(codedRouteName("contact")).toBe("Contact");
    expect(codedRouteName("find-a-therapist")).toBe("Find a therapist");
    // No shorter menu word, so its public name.
    expect(codedRouteName("committee")).toBe("The Committee");
  });

  it("names a heading by its own words, because it has nothing else", () => {
    expect(navLabel({ kind: "heading", label: "Society", name: "" })).toBe("Society");
  });
});

describe("what to call a page in a menu", () => {
  // The four rows on the real site where the two names disagree, and the reason
  // this function is not just `heading`. Values read off the database rather
  // than invented.
  it("🛑 does not offer a designed opening line as a menu item", () => {
    expect(pageMenuName("About", "A community built around the existential approach.", "about")).toBe("About");
  });

  it("does not offer a title carrying the site's own name either", () => {
    // The import baked the suffix into two rows, so the shorter name is the h1.
    expect(pageMenuName("Quarterly Circular · Example Society", "Quarterly Circular", "quarterly-circular")).toBe("Quarterly Circular");
    expect(pageMenuName("For contributors · Existential Analysis", "Information for contributors", "for-contributors")).toBe("Information for contributors");
  });

  it("keeps the shorter of two ordinary names", () => {
    expect(pageMenuName("UKCP registration", "UKCP registration through the Society", "ukcp-registration")).toBe("UKCP registration");
    expect(pageMenuName("Constitution", "Constitution of the Society", "constitution")).toBe("Constitution");
    expect(pageMenuName("A short history", "Founded on a question", "about/history")).toBe("A short history");
  });

  it("takes whichever one it has", () => {
    expect(pageMenuName(null, "Advertising", "about/publications/advertising")).toBe("Advertising");
    expect(pageMenuName("Advertising", "   ", "about/publications/advertising")).toBe("Advertising");
  });

  it("falls back to the address rather than to nothing", () => {
    // Only a page created outside the editor can have neither name, and an
    // empty menu item is worse than an ugly one.
    expect(pageMenuName(null, null, "supervision-guidance")).toBe("Supervision guidance");
  });
});

describe("which top-menu row IS a code section", () => {
  const row = (id: string, slug: string, pageId: string | null = null, parentId: string | null = null): NavSectionNode => ({
    id,
    root: "menu",
    parentId,
    pageId,
    slug,
  });

  it("is the section's own code route at the top level", () => {
    expect(navSectionOf(row("j", "journal"))).toBe("journal");
    expect(navSectionOf(row("e", "events"))).toBe("events");
    expect(navSectionOf(row("f", "find-a-therapist"))).toBe("directory");
    // Below the top level it is a link to the section, not the section.
    expect(navSectionOf(row("r", "journal", null, "j"))).toBeNull();
  });

  it("🛑 is never a page at an address under a section, nor another route there", () => {
    // Since addresses follow the menu, the Journal's own pages live at
    // /journal/…; treated as a section, one added to the top menu would wear the
    // Journal's Unpublish, which takes the whole Journal off.
    expect(navSectionOf(row("p", "journal/for-contributors", "page-1"))).toBeNull();
    expect(navSectionOf(row("i", "journal/issues"))).toBeNull();
  });

  it("🛑 so a page under such a row does not come off with the Journal", () => {
    const tree: NavSectionNode[] = [
      row("j", "journal"),
      row("a", "journal/about", "about-page", "j"),
      row("p", "journal/for-contributors", "contributors-page"),
      row("c", "reviewers", "reviewers-page", "p"),
    ];
    expect(pageIdsUnderSection(tree, "journal")).toEqual(["about-page"]);
  });
});
