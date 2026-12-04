// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { INSERT_GROUPS } from "../../src/admin/RichText";
import { INSERTS, matchInserts } from "../../src/admin/page-inserts";
import { EMBED_GROUPS, EMBED_KINDS, EMBED_LABELS } from "../../src/lib/site-blocks";

/**
 * The insert menu is built from EMBED_GROUPS, so a kind that is in no group is
 * a thing the Society can no longer put on a page — and nothing would say so. The
 * menu would simply be one item shorter than it was.
 */
describe("what the insert menu offers", () => {
  it("🛑 puts every embed in exactly one group", () => {
    const grouped = EMBED_GROUPS.flatMap((g) => g.kinds);
    expect([...grouped].sort()).toEqual([...EMBED_KINDS].sort());
    expect(new Set(grouped).size, "an embed is in two groups").toBe(grouped.length);
  });

  it("separates asking the visitor for something from showing them something", () => {
    // Inserting a form is one thing, inserting a list is another. Pinned by
    // the two donation forms and the signup being together, and apart from the
    // events list.
    const forms = EMBED_GROUPS.find((g) => g.label === "Forms")!;
    expect(forms.kinds).toContain("donate-general");
    expect(forms.kinds).toContain("mailing-list");
    expect(forms.kinds).not.toContain("upcoming-events");
  });

  it("gives every kind a label, so no menu item is blank", () => {
    for (const kind of EMBED_KINDS) expect(EMBED_LABELS[kind]?.trim()).toBeTruthy();
  });
});

/**
 * The round-2 blocks are NODES, not embeds — a button, a contact form and an
 * events teaser each carry their own settings, so they are not entries in
 * EMBED_KINDS. They still belong in the embeds' groups, because the reader does
 * not care about that distinction: "Send us a message" is a form.
 *
 * 🛑 THE MENU JOINS THEM BY GROUP LABEL, which is a string. Rename a group and
 * the extras would silently vanish from the menu — one item shorter, nothing
 * said. This is the test that notices.
 */
describe("the round-2 blocks reach the insert menu", () => {
  const items = (group: string): string[] => INSERT_GROUPS.find((g) => g.label === group)?.items.map((i) => i.label) ?? [];

  it("offers a button and a question alongside the pictures and callouts", () => {
    expect(items("Content")).toContain("Button");
    expect(items("Content")).toContain("Question and answer");
  });

  it("puts the contact form with the forms, not with the lists", () => {
    // A FORM asks the visitor for something, a LIST shows them something the
    // site already knows.
    expect(items("Forms")).toContain("Send us a message");
    expect(items("Lists and facts")).not.toContain("Send us a message");
  });

  it("puts the events cards with the lists, not with the forms", () => {
    expect(items("Lists and facts")).toContain("Events, as three cards");
    expect(items("Forms")).not.toContain("Events, as three cards");
  });

  it("still offers every embed, so joining the extras in did not displace one", () => {
    const all = INSERT_GROUPS.flatMap((g) => g.items.map((i) => i.label));
    for (const kind of EMBED_KINDS) expect(all).toContain(EMBED_LABELS[kind]);
  });

  it("names every menu item exactly once, so no two do the same thing", () => {
    const all = INSERT_GROUPS.flatMap((g) => g.items.map((i) => i.label));
    expect(new Set(all).size, all.join(", ")).toBe(all.length);
  });
});

/**
 * The slash menu (`/` at the caret) and the toolbar's "Insert block" menu are
 * ONE catalogue read two ways — the whole point of the second door is that it
 * offers the same blocks under the same names. These are the claims that would
 * break silently: a filter that stops finding a block, or a keyword that names
 * nothing.
 */
describe("what typing / finds", () => {
  it("offers the whole menu, groups and all, before anything is typed", () => {
    expect(matchInserts("")).toEqual(INSERT_GROUPS);
    expect(matchInserts("   ")).toEqual(INSERT_GROUPS);
  });

  it("finds a block by its label, whatever the case", () => {
    const found = matchInserts("callout").flatMap((g) => g.items.map((i) => i.label));
    expect(found).toEqual(["Callout"]);
    expect(matchInserts("CALLOUT").flatMap((g) => g.items.map((i) => i.label))).toEqual(["Callout"]);
  });

  it("🛑 finds it by the word a hand reaches for, not only the label", () => {
    // The reason the keywords exist: none of these words is IN the label it
    // has to find, and a slash menu that answers "no blocks" to the obvious
    // word is worse than no slash menu.
    const labels = (q: string) => matchInserts(q).flatMap((g) => g.items.map((i) => i.label));
    expect(labels("faq")).toContain("Question and answer");
    expect(labels("image")).toContain("Picture");
    expect(labels("photo")).toContain("Picture");
    expect(labels("count")).toContain("Live number");
    expect(labels("contact")).toContain("Send us a message");
    expect(labels("policies")).toContain("Document list");
  });

  it("drops the groups it has emptied, so the panel has no headings over nothing", () => {
    const groups = matchInserts("callout");
    expect(groups.map((g) => g.label)).toEqual(["Content"]);
  });

  it("returns nothing for a word that names no block — which is how a literal slash gets by", () => {
    // `/about/history` typed as an address: the second slash cannot open the
    // panel (it has no space before it), and this is the belt to that brace.
    expect(matchInserts("history")).toEqual([]);
  });

  it("never offers a block the toolbar does not, and never misses one", () => {
    expect(matchInserts("").flatMap((g) => g.items)).toEqual(INSERTS);
  });
});
